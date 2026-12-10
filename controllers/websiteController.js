import crypto from 'crypto';
import Razorpay from 'razorpay';
import axios from '../services/httpClient.js';
import WebCity from '../models/WebCity.js';
import WebFareRule from '../models/WebFareRule.js';
import WebAddon from '../models/WebAddon.js';
import { resolveAddons } from '../services/webAddonService.js';
import WebBooking from '../models/WebBooking.js';
import Setting from '../models/Setting.js';
import { resolveDistance } from '../services/webDistanceService.js';
import { getAutoCompleteSuggestions, reverseGeocode } from '../services/mapsService.js';
import { calculateWebFare, splitPayment, TRIP_TYPES, AIRPORT_DIRS } from '../services/webFareService.js';
import { findZoneForTrip, getActiveZones, publicZone } from '../services/webZoneService.js';
import { findLocalCityForTrip } from '../services/webLocalPricingService.js';
import { sendBookingConfirmation } from '../services/webNotifyService.js';
import { applyCoupon, listPublicCoupons, normalizeCode } from '../services/webCouponService.js';
import WebCoupon from '../models/WebCoupon.js';
import GoogleReview from '../models/GoogleReview.js';
import { getPresignedUrl } from '../services/r2Service.js';
import { createTtlCache } from '../services/ttlCache.js';
import { publicReadCache } from '../services/webCache.js';
import { buildReceiptPdf, receiptFileName } from '../services/receiptPdf.js';
import { isServiceablePlace, SERVICE_UNAVAILABLE_MESSAGE } from '../config/serviceAreas.js';

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// "Railway Rd, Colony, Varanasi, Uttar Pradesh, India" -> "Varanasi, Uttar Pradesh" (keeps labels short but unambiguous)
const shortRegion = (secondary) =>
  String(secondary || '').replace(/,?\s*India$/i, '').split(',').map((x) => x.trim()).filter(Boolean).slice(-2).join(', ');
const fail = (res, status, error, message) => res.status(status).json({ success: false, error, message });

// publicReadCache (web config, vehicles) lives in services/webCache.js so admin writes can clear it.
// Place suggestions per typed query: Google Places is the slowest call on the site and is hit on every keystroke.
const suggestCache = createTtlCache({ ttlMs: 10 * 60 * 1000, maxEntries: 1500 });

const getPartPercent = async () => {
  const s = await Setting.findOne().lean();
  return s?.webPartPaymentPercent || 15;
};

const newBookingId = () => {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(9);
  return 'GIC-' + Array.from(bytes, (b) => chars[b % chars.length]).join('');
};

// "YYYY-MM-DD" for today in IST
const todayIST = () => new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);

const publicBooking = (b) => ({
  bookingId: b.bookingId,
  status: b.status,
  passenger: {
    name: b.passenger.name,
    mobile: b.passenger.mobile,
    email: b.passenger.email,
    pickupAddress: b.passenger.pickupAddress,
  },
  trip: {
    from: b.trip.from, to: b.trip.to, stop: b.trip.stop, date: b.trip.date, time: b.trip.time,
    tripType: b.trip.tripType, airportDir: b.trip.airportDir || '', distanceKm: b.trip.distanceKm,
  },
  vehicle: { name: b.vehicle.name, model: b.vehicle.model },
  fare: {
    baseFare: b.fare.baseFare,
    extraKmFare: b.fare.extraKmFare,
    driverAllowance: b.fare.driverAllowance,
    gst: b.fare.gst,
    discount: b.fare.discount,
    couponCode: b.fare.couponCode,
    addons: (b.fare.addons || []).map((a) => ({ label: a.label, price: a.price })),
    total: b.fare.total,
    paidNow: b.fare.paidNow,
    payLater: b.fare.payLater,
    paymentOption: b.fare.paymentOption,
  },
  ...(b.airportPricing?.slab ? { airportPricing: b.airportPricing } : {}),
  paymentStatus: b.payment.status,
  bookedAt: b.createdAt,
  // Tracking: the booking ID is the customer's only credential, so only what they need is exposed.
  confirmedAt: b.payment.paidAt || b.createdAt,
  statusHistory: (b.statusHistory || []).map((h) => ({ status: h.status, at: h.at })),
  cancelReason: b.status === 'cancelled' ? b.cancelReason : '',
  driver: b.assignedDriver?.name
    ? { name: b.assignedDriver.name, phone: b.assignedDriver.phone || '', vehicleNumber: b.assignedDriver.vehicleNumber || '', vehicleModel: b.assignedDriver.vehicleModel || '' }
    : b.assignedPartner?.name
      ? { name: b.assignedPartner.name, phone: b.assignedPartner.phone || '', vehicleNumber: b.assignedPartner.vehicleNumber || '' }
      : null,
});

// GET /api/locations/suggest-destination?q=agra  — Google Places only (TO field, unlimited)
export const suggestDestinations = async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    if (q.length < 2) return res.json({ suggestions: [] });

    const airportsOnly = req.query.type === 'airport';
    // Outstation (One Way / Round Trip): only places inside the served cities.
    const restrict = req.query.area === 'outstation';
    // Airport trips stay inside one city: `city` is "name" or "alias1|alias2" and results must mention one of them.
    const cityAlts = String(req.query.city || '').toLowerCase().split('|').map((s) => s.split(',')[0].trim()).filter(Boolean);
    const city = cityAlts[0] || '';

    const suggestions = await suggestCache.wrap(`${airportsOnly ? 'to-airport' : 'to'}${restrict ? '-svc' : ''}:${cityAlts.join('|')}:${q.toLowerCase()}`, async () => {
      let places = await getAutoCompleteSuggestions(city ? `${q} ${city}` : q, airportsOnly ? { airports: true } : { cities: false });
      if (airportsOnly) {
        // Belt and braces: Google can still return nearby roads/hotels, so keep only real airports.
        places = places.filter((p) => p.types.some((t) => t === 'airport' || t === 'international_airport'));
      }
      if (city) {
        places = places.filter((p) => {
          const text = `${p.mainText} ${p.secondaryText} ${p.description}`.toLowerCase();
          return cityAlts.some((c) => text.includes(c));
        });
      }
      if (restrict) places = places.filter((p) => isServiceablePlace(p.mainText, p.secondaryText));
      const seen = new Set();
      const out = [];
      for (const p of places) {
        const state = shortRegion(p.secondaryText);
        // Keep the state in the value so "Chandigarh, Punjab" and "Chandigarh, Haryana" stay distinct for routing.
        const label = state ? `${p.mainText}, ${state}` : p.mainText;
        if (seen.has(label.toLowerCase())) continue;
        seen.add(label.toLowerCase());
        out.push({ label, value: label });
      }
      return out;
    });
    res.json({ suggestions: suggestions.slice(0, 8) });
  } catch (err) {
    console.error('suggestDestinations:', err);
    res.json({ suggestions: [] });
  }
};

// Hourly rentals start only in the admin-listed cities (WebCity.hourlyRental). With no city flagged the rule is off.
const isHourlyCity = async (name) => {
  if (!(await WebCity.exists({ isActive: true, hourlyRental: true }))) return true;
  const city = String(name || '').split(',')[0].trim();
  return !!city && !!(await WebCity.exists({ isActive: true, hourlyRental: true, name: new RegExp('^' + escapeRegex(city) + '$', 'i') }));
};

// GET /api/locations/reverse?lat=28.56&lng=77.10  — "use my current location": GPS point -> street address (India only)
export const reverseLocation = async (req, res) => {
  const lat = Number(req.query.lat);
  const lng = Number(req.query.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat < 6 || lat > 38 || lng < 67 || lng > 98) {
    return fail(res, 400, 'VALIDATION_ERROR', 'A valid location in India is required');
  }
  try {
    res.set('Cache-Control', 'no-store'); // a customer's position is never cached
    res.json(await reverseGeocode(lat, lng));
  } catch (err) {
    fail(res, 422, 'LOCATION_UNAVAILABLE', 'Could not find an address for your location');
  }
};

// GET /api/locations/serviceable?places=Agra, Uttar Pradesh|Hotel X, Jaipur  — outstation search guard for typed (unpicked) places
export const checkServiceable = (req, res) => {
  const places = String(req.query.places || '').split('|').map((x) => x.trim()).filter(Boolean);
  const bad = places.filter((p) => !isServiceablePlace(p));
  if (bad.length) return res.json({ serviceable: false, places: bad, message: SERVICE_UNAVAILABLE_MESSAGE });
  res.json({ serviceable: true });
};

// GET /api/locations/suggest?q=del  — FROM field: admin-managed cities only (limited list)
export const suggestLocations = async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    if (q.length < 2) return res.json({ suggestions: [] });

    const restrict = req.query.area === 'outstation';
    const suggestions = await suggestCache.wrap(`from${restrict ? '-svc' : ''}:${q.toLowerCase()}`, async () => {
      const rx = new RegExp('^' + escapeRegex(q), 'i');
      const cities = await WebCity.find({ isActive: true, name: rx })
        .sort({ isPopular: -1, name: 1 })
        .limit(8)
        .lean();
      const list = cities
        .filter((c) => !restrict || isServiceablePlace(c.name, c.state))
        .map((c) => ({ label: c.state ? `${c.name}, ${c.state}` : c.name, value: c.name }));

      // Pickup can be anywhere: admin cities first, then any place from Google Places.
      const seen = new Set(list.map((s) => s.label.toLowerCase()));
      try {
        const places = await getAutoCompleteSuggestions(q, { cities: false });
        for (const p of places) {
          if (restrict && !isServiceablePlace(p.mainText, p.secondaryText)) continue;
          const state = shortRegion(p.secondaryText);
          const label = state ? `${p.mainText}, ${state}` : p.mainText;
          if (seen.has(label.toLowerCase())) continue;
          seen.add(label.toLowerCase());
          list.push({ label, value: label });
        }
      } catch (e) {
        console.error('suggestLocations places:', e.message);
      }

      return list;
    });

    res.json({ suggestions: suggestions.slice(0, 8) });
  } catch (err) {
    console.error('suggestLocations:', err);
    res.json({ suggestions: [] });
  }
};

// from→to, or from→stop→to when a stop is given
const resolveTripDistance = async (from, to, stop) => {
  if (!stop) return resolveDistance(String(from), String(to));
  const [leg1, leg2] = await Promise.all([resolveDistance(String(from), stop), resolveDistance(stop, String(to))]);
  return {
    distanceKm: leg1.distanceKm + leg2.distanceKm,
    durationMins: leg1.durationMins + leg2.durationMins,
    routeLabel: `${from} → ${stop} → ${to}`,
    source: leg1.source === 'api' || leg2.source === 'api' ? 'api' : leg1.source,
  };
};

// GET /api/distance?from=Delhi&to=Agra[&stop=Mathura]  — with a stop, distance is from→stop + stop→to
export const getDistance = async (req, res) => {
  try {
    const { from, to } = req.query;
    const stop = String(req.query.stop || '').trim();
    if (!from || !to) return fail(res, 400, 'VALIDATION_ERROR', 'from and to are required');
    res.json(await resolveTripDistance(from, to, stop));
  } catch (err) {
    fail(res, 422, 'DISTANCE_UNAVAILABLE', err.message);
  }
};

// GET /api/web-config - everything the search UI needs that used to be hard-coded in the frontend
export const getWebConfig = async (req, res) => {
  try {
    res.json(await publicReadCache.wrap('web-config', async () => {
      const [cities, rules, setting, addons, hourlyCities, zones] = await Promise.all([
        WebCity.find({ isActive: true, isPopular: true }).sort({ name: 1 }).limit(24).lean(),
        WebFareRule.find({ isActive: true }).lean(),
        Setting.findOne().lean(),
        WebAddon.find({ isActive: true }).sort({ sortOrder: 1, createdAt: 1 }).lean(),
        WebCity.find({ isActive: true, hourlyRental: true }).sort({ hourlyOrder: 1, name: 1 }).lean(),
        getActiveZones().catch(() => []),
      ]);

      const pkgs = new Map();
      rules.forEach((r) => r.packages.forEach((p) => { if (!pkgs.has(p.label)) pkgs.set(p.label, { label: p.label, hours: p.hours, km: p.km }); }));

      return {
        popularCities: cities.map((c) => ({ name: c.name, state: c.state || '' })),
        hourlyCities: hourlyCities.map((c) => ({ name: c.name, state: c.state || '' })),
        localPackages: [...pkgs.values()].sort((a, b) => a.hours - b.hours || a.km - b.km),
        maxSeats: rules.reduce((m, r) => Math.max(m, r.seats || 0), 0),
        freeCancelMinutes: setting?.webFreeCancelMinutes ?? 60,
        policies: (setting?.webPolicies || []).map((p) => ({ kind: p.kind, title: p.title, text: p.text, tripTypes: p.tripTypes || [] })),
        partPaymentPercent: setting?.webPartPaymentPercent ?? 15,
        cashToDriverEnabled: setting?.webCashToDriverEnabled !== false,
        addons: addons.map((a) => ({ code: a.code, title: a.title, price: a.price, unit: a.unit, badge: a.badge || '', tripTypes: a.tripTypes || [] })),
        // Destination surcharges (e.g. Char Dham +70%), so the website's pages show the same rates as the search.
        fareZones: zones.map(publicZone),
      };
    }));
  } catch (err) {
    console.error('getWebConfig:', err);
    fail(res, 500, 'SERVER_ERROR', 'Could not load configuration');
  }
};

// GET /api/fare/vehicles - vehicle list for the cab cards
export const listVehicleTypes = async (req, res) => {
  try {
    res.json(await publicReadCache.wrap('fare-vehicles', async () => {
      const rules = await WebFareRule.find({ isActive: true }).sort({ sortOrder: 1, perKmOneway: 1 }).lean();
      const vehicles = await Promise.all(rules.map(async (r) => ({
        id: r.vehicleType, name: r.name, model: r.model, seats: r.seats, bags: r.bags || 0, rating: r.rating || 0, fuelType: r.fuelType || '', gstPercent: r.gstPercent, imageUrl: await getPresignedUrl(r.imageUrl),
        packages: r.packages.map((p) => ({ label: p.label, hours: p.hours, km: p.km, price: p.price })),
      })));
      return { vehicles };
    }));
  } catch (err) {
    fail(res, 500, 'SERVER_ERROR', 'Could not fetch vehicles');
  }
};

// Airport trips need a direction (pickup from / drop to the airport); anything else is ignored.
const normalizeAirportDir = (tripType, dir) => {
  if (tripType !== 'airport') return '';
  const d = String(dir || '').toLowerCase();
  if (!AIRPORT_DIRS.includes(d)) throw Object.assign(new Error('airportDir must be "from" or "to" for airport trips'), { code: 'VALIDATION_ERROR' });
  return d;
};

// from / to / stop are the places the customer searched: they decide the fare zone (e.g. Char Dham +70%).
// The zone is always looked up here on the server; a client can never choose or skip it.
const computeForRequest = async ({ vehicleType, distanceKm, tripType, package: pkg, days, airportDir, from = '', to = '', stop = '' }) => {
  if (!TRIP_TYPES.includes(tripType)) throw Object.assign(new Error('Invalid tripType'), { code: 'VALIDATION_ERROR' });
  airportDir = normalizeAirportDir(tripType, airportDir);
  const rule = await WebFareRule.findOne({ vehicleType: String(vehicleType || '').toLowerCase(), isActive: true });
  if (!rule) throw Object.assign(new Error('Vehicle type not available'), { code: 'VEHICLE_NOT_FOUND' });
  // Hourly rentals: the pickup city's % (e.g. Udaipur +35%). Other trip types: a destination fare zone.
  const [zone, city] = await Promise.all([
    findZoneForTrip({ from, to, stop, tripType, vehicleType: rule.vehicleType }),
    findLocalCityForTrip({ tripType, from }),
  ]);
  const fare = calculateWebFare(rule, {
    distanceKm, tripType, packageLabel: pkg, days, airportDir,
    surchargePercent: zone?.percent || 0, localPercent: city?.percent || 0,
  });
  return { rule, fare, zone, city };
};

// Places of the trip, as plain strings (query or body).
const tripPlaces = (src = {}) => ({
  from: String(src.from || '').slice(0, 300),
  to: String(src.to || '').slice(0, 300),
  stop: String(src.stop || '').slice(0, 300),
});

// Public fare response: the surcharge is part of the rate, so only the totals are sent.
const publicFare = ({ surcharge, citySurcharge, ...fare }) => fare;

// POST /api/fare/calculate
export const calculateFareApi = async (req, res) => {
  try {
    const { vehicleType, distanceKm, tripType = 'oneway', package: pkg = '', days = 1, airportDir } = req.body || {};
    const dist = Number(distanceKm);
    if (!vehicleType || !Number.isFinite(dist) || dist < 0 || dist > 6000) {
      return fail(res, 400, 'VALIDATION_ERROR', 'vehicleType and a valid distanceKm are required');
    }
    const { fare } = await computeForRequest({ vehicleType, distanceKm: dist, tripType, package: pkg, days, airportDir, ...tripPlaces(req.body) });
    const pct = await getPartPercent();
    res.json({
      ...publicFare(fare),
      paymentOptions: {
        full: { paidNow: fare.total, payLater: 0 },
        part: { percent: pct, ...splitPayment(fare.total, 'part', pct) },
      },
    });
  } catch (err) {
    const status = err.code === 'VEHICLE_NOT_FOUND' ? 404 : 400;
    fail(res, status, err.code || 'FARE_ERROR', err.message);
  }
};

// Shared by /coupons/* : fare for the cart, derived on the server.
const cartFare = async (body) => {
  const { vehicleType, distanceKm, tripType = 'oneway', package: pkg = '', days = 1, airportDir } = body || {};
  const dist = Number(distanceKm);
  if (!vehicleType || !Number.isFinite(dist) || dist < 0 || dist > 6000) {
    throw Object.assign(new Error('vehicleType and a valid distanceKm are required'), { code: 'VALIDATION_ERROR' });
  }
  const { fare } = await computeForRequest({ vehicleType, distanceKm: dist, tripType, package: pkg, days, airportDir, ...tripPlaces(body) });
  return { fare, tripType, vehicleType: String(vehicleType).toLowerCase() };
};

// GET /api/coupons/available?vehicleType=&distanceKm=&tripType=&package=
export const listCouponsApi = async (req, res) => {
  try {
    const { fare, tripType, vehicleType } = await cartFare(req.query);
    res.json({ coupons: await listPublicCoupons({ total: fare.total, tripType, vehicleType }) });
  } catch (err) {
    fail(res, 400, err.code || 'FARE_ERROR', err.message);
  }
};

// POST /api/coupons/validate  { code, vehicleType, distanceKm, tripType, package, days, mobile? }
export const validateCouponApi = async (req, res) => {
  try {
    const { fare, tripType, vehicleType } = await cartFare(req.body);
    const mobile = String(req.body?.mobile || '').replace(/\D/g, '').slice(-10);
    const result = await applyCoupon(req.body?.code, { total: fare.total, tripType, vehicleType, mobile });
    if (!result.ok) return fail(res, 400, 'COUPON_INVALID', result.message);

    const finalTotal = fare.total - result.discount;
    const pct = await getPartPercent();
    res.json({
      valid: true,
      code: result.coupon.code,
      title: result.coupon.title,
      discount: result.discount,
      total: fare.total,
      finalTotal,
      paymentOptions: {
        full: { paidNow: finalTotal, payLater: 0 },
        part: { percent: pct, ...splitPayment(finalTotal, 'part', pct) },
      },
    });
  } catch (err) {
    fail(res, 400, err.code || 'COUPON_ERROR', err.message);
  }
};

// POST /api/booking/create
export const createBooking = async (req, res) => {
  try {
    const { passenger = {}, trip = {}, vehicle = {}, fare: clientFare = {} } = req.body || {};
    const name = String(passenger.name || '').trim();
    const mobile = String(passenger.mobile || '').replace(/\D/g, '').slice(-10);
    const email = String(passenger.email || '').trim();
    const pickupAddress = String(passenger.pickupAddress || '').trim();

    if (name.length < 2) return fail(res, 400, 'VALIDATION_ERROR', 'Passenger name is required');
    if (mobile.length < 5) return fail(res, 400, 'VALIDATION_ERROR', 'Enter a valid mobile number');
    if (email && !/^\S+@\S+\.\S+$/.test(email)) return fail(res, 400, 'VALIDATION_ERROR', 'Enter a valid email');
    if (!pickupAddress) return fail(res, 400, 'VALIDATION_ERROR', 'Pickup address is required');
    if (!trip.from || !/^\d{4}-\d{2}-\d{2}$/.test(trip.date || '') || !/^\d{2}:\d{2}$/.test(trip.time || '')) {
      return fail(res, 400, 'VALIDATION_ERROR', 'Trip from, date (YYYY-MM-DD) and time (HH:mm) are required');
    }
    if (trip.date < todayIST()) return fail(res, 400, 'VALIDATION_ERROR', 'Trip date cannot be in the past');

    const tripType = trip.tripType || 'oneway';
    if (tripType !== 'local' && !trip.to) return fail(res, 400, 'VALIDATION_ERROR', 'Drop city is required');
    if (tripType === 'local' && !(await isHourlyCity(trip.from))) {
      return fail(res, 422, 'SERVICE_NOT_AVAILABLE', 'Hourly rentals are not available in this city');
    }

    // Never trust client distance/fare: re-derive on the server.
    const stop = String(trip.stop || '').trim();
    let distanceKm = Number(trip.distanceKm) || 0;
    if (trip.to) {
      try { distanceKm = (await resolveTripDistance(trip.from, trip.to, stop)).distanceKm; } catch { /* keep client value */ }
    }
    if (tripType !== 'local' && !(distanceKm > 0)) {
      return fail(res, 422, 'DISTANCE_UNAVAILABLE', 'Could not determine trip distance');
    }

    // Round trip: days come from pickup -> return date, never from the client's number.
    const returnDate = /^\d{4}-\d{2}-\d{2}$/.test(trip.returnDate || '') ? trip.returnDate : '';
    if (tripType === 'roundtrip' && returnDate && returnDate < trip.date) {
      return fail(res, 400, 'VALIDATION_ERROR', 'Return date cannot be before the pickup date');
    }
    const tripDays = tripType === 'roundtrip' && returnDate
      ? Math.min(30, Math.max(1, Math.round((Date.parse(returnDate) - Date.parse(trip.date)) / 86400000) + 1))
      : Math.max(1, Math.min(30, Number(trip.days) || 1));

    let computed;
    try {
      computed = await computeForRequest({
        vehicleType: vehicle.id, distanceKm, tripType, package: trip.package, days: tripDays, airportDir: trip.airportDir,
        from: trip.from, to: trip.to || '', stop,
      });
    } catch (err) {
      return fail(res, err.code === 'VEHICLE_NOT_FOUND' ? 404 : 400, err.code || 'FARE_ERROR', err.message);
    }

    const duplicate = await WebBooking.findOne({
      'passenger.mobile': mobile, 'trip.from': trip.from, 'trip.to': trip.to || '',
      'trip.date': trip.date, 'trip.time': trip.time, status: { $ne: 'cancelled' },
    });
    if (duplicate) return fail(res, 409, 'DUPLICATE_BOOKING', 'A booking already exists for this trip');

    const paymentOption = ['full', 'cash'].includes(clientFare.paymentOption) ? clientFare.paymentOption : 'part';
    if (paymentOption === 'cash') {
      // Pay-to-driver: only when enabled, and with a cap per mobile number so unpaid bookings cannot be spammed.
      const setting = await Setting.findOne().lean();
      if (setting?.webCashToDriverEnabled === false) {
        return fail(res, 400, 'CASH_NOT_AVAILABLE', 'Pay to driver is not available right now. Please pay online.');
      }
      const maxOpen = setting?.webCashMaxOpenBookings || 3;
      const open = await WebBooking.countDocuments({
        'passenger.mobile': mobile, 'fare.paymentOption': 'cash',
        status: { $in: ['confirmed', 'assigned', 'in_progress'] }, 'trip.date': { $gte: todayIST() },
      });
      if (open >= maxOpen) {
        return fail(res, 429, 'TOO_MANY_CASH_BOOKINGS', `You already have ${open} upcoming pay-to-driver bookings. Please pay online for this one.`);
      }
    }
    const f = computed.fare;

    // Coupon: re-validated here, the client's discount is never trusted.
    let discount = 0;
    let couponCode = '';
    if (clientFare.couponCode) {
      const applied = await applyCoupon(clientFare.couponCode, {
        total: f.total, tripType, vehicleType: computed.rule.vehicleType, mobile,
      });
      if (!applied.ok) return fail(res, 400, 'COUPON_INVALID', applied.message);
      discount = applied.discount;
      couponCode = applied.coupon.code;
    }
    // Add-ons: priced here from server data (never the client's amounts) and added on top of the discounted fare.
    let addons;
    try {
      addons = await resolveAddons(clientFare.addons, {
        tripType, billableKm: f.billableKm, city: String(trip.to || trip.from).split(',')[0].trim(),
      });
    } catch (err) {
      return fail(res, 400, err.code || 'ADDON_ERROR', err.message);
    }
    const payableTotal = f.total - discount + addons.total;
    const { paidNow, payLater } = splitPayment(payableTotal, paymentOption, await getPartPercent());

    const booking = await WebBooking.create({
      bookingId: newBookingId(),
      passenger: {
        name, mobile, email, pickupAddress,
        dropAddress: passenger.dropAddress || '', instructions: passenger.instructions || '',
      },
      trip: {
        from: trip.from, to: trip.to || '', stop, date: trip.date, time: trip.time, tripType,
        package: trip.package || '', airportDir: tripType === 'airport' ? String(trip.airportDir).toLowerCase() : '', days: tripDays, returnDate: tripType === 'roundtrip' ? returnDate : '', distanceKm,
      },
      vehicle: {
        id: computed.rule.vehicleType, name: computed.rule.name,
        model: computed.rule.model, seats: computed.rule.seats,
      },
      fare: {
        baseFare: f.baseFare, includedKm: f.includedKm, extraKmRate: f.perKmAfter,
        includedHours: f.includedHours, extraHourRate: f.perHourAfter, extraKmFare: f.extraKmFare, driverAllowance: f.driverAllowance, gst: f.gst,
        addons: addons.items, discount, couponCode, total: payableTotal, paymentOption, paidNow, payLater,
        // Fare zone that priced this booking (kept even if the zone is later edited or deleted).
        surcharge: computed.zone
          ? { zoneCode: computed.zone.zone.code, zoneName: computed.zone.zone.name, percent: f.surcharge.percent, amount: f.surcharge.amount, matchedPlace: computed.zone.matchedPlace }
          : undefined,
        // Hourly rental city % that priced this booking (kept even if the admin changes it later).
        citySurcharge: computed.city && f.citySurcharge?.percent > 0
          ? { cityId: computed.city.cityId, cityName: computed.city.cityName, percent: f.citySurcharge.percent, amount: f.citySurcharge.amount }
          : undefined,
      },
      // Airport trips: the slab and rates that priced this booking.
      airportPricing: f.airport || undefined,
    });

    if (paymentOption === 'cash') {
      // Nothing to pay online, so the booking is final now: count the coupon and send the confirmation email.
      if (couponCode) WebCoupon.updateOne({ code: couponCode }, { $inc: { usedCount: 1 } }).catch(() => {});
      sendBookingConfirmation(booking)
        .then(async (r) => { booking.notification = r; await booking.save(); })
        .catch(() => {});
    }

    res.status(201).json({
      success: true,
      bookingId: booking.bookingId,
      status: booking.status,
      fare: { total: payableTotal, discount, couponCode, paymentOption, paidNow, payLater },
      message: 'Booking created successfully',
    });
  } catch (err) {
    console.error('createBooking:', err);
    fail(res, 500, 'SERVER_ERROR', 'Could not create booking');
  }
};

// GET /api/booking/:bookingId
export const getBooking = async (req, res) => {
  try {
    const booking = await WebBooking.findOne({ bookingId: String(req.params.bookingId).toUpperCase() })
      .populate('assignedPartner', 'name phone vehicleNumber');
    if (!booking) return fail(res, 404, 'BOOKING_NOT_FOUND', 'Booking not found');
    res.json(publicBooking(booking));
  } catch (err) {
    fail(res, 500, 'SERVER_ERROR', 'Could not fetch booking');
  }
};

// GET /api/booking/:bookingId/receipt - the receipt as a PDF download. Like getBooking, the booking ID is the credential.
export const downloadReceipt = async (req, res) => {
  try {
    const booking = await WebBooking.findOne({ bookingId: String(req.params.bookingId).toUpperCase() });
    if (!booking) return fail(res, 404, 'BOOKING_NOT_FOUND', 'Booking not found');
    const pdf = buildReceiptPdf(booking, {
      brand: process.env.APP_NAME || 'GoIndiaCab',
      supportPhone: process.env.SUPPORT_PHONE || '',
      supportEmail: process.env.SUPPORT_EMAIL || process.env.BREVO_FROM_EMAIL || '',
    });
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${receiptFileName(booking)}"`,
      'Content-Length': pdf.length,
      'Cache-Control': 'no-store', // personal details: never cached by browsers or proxies
    });
    res.end(pdf);
  } catch (err) {
    console.error('downloadReceipt:', err);
    fail(res, 500, 'SERVER_ERROR', 'Could not create the receipt');
  }
};

const getRazorpay = () => {
  if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) return null;
  return new Razorpay({ key_id: process.env.RAZORPAY_KEY_ID, key_secret: process.env.RAZORPAY_KEY_SECRET });
};

// POST /api/payment/create-order - amount always comes from the booking, never from the client
export const createPaymentOrder = async (req, res) => {
  try {
    const { bookingId } = req.body || {};
    if (!bookingId) return fail(res, 400, 'VALIDATION_ERROR', 'bookingId is required');
    const booking = await WebBooking.findOne({ bookingId: String(bookingId).toUpperCase() });
    if (!booking) return fail(res, 404, 'BOOKING_NOT_FOUND', 'Booking not found');
    if (booking.status === 'cancelled') return fail(res, 409, 'BOOKING_CANCELLED', 'Booking is cancelled');
    if (booking.payment.status === 'paid') return fail(res, 409, 'ALREADY_PAID', 'Booking is already paid');
    // cash bookings can still pay online via /paynow — use full remaining amount
    const isCash = booking.fare.paymentOption === 'cash';
    const amountToCharge = isCash ? booking.fare.total : booking.fare.paidNow;

    const amountPaise = Math.round(amountToCharge * 100);
    if (amountPaise < 100) {
      console.error(`createPaymentOrder: invalid amount (${amountToCharge}) for booking ${booking.bookingId}`);
      return fail(res, 400, 'INVALID_AMOUNT', 'Payable amount is too low to initiate a payment');
    }

    const rzp = getRazorpay();
    if (!rzp) return fail(res, 503, 'PAYMENT_NOT_CONFIGURED', 'Online payment is not available right now');

    let order;
    try {
      order = await rzp.orders.create({
        amount: amountPaise,
        currency: 'INR',
        receipt: booking.bookingId,
        notes: { bookingId: booking.bookingId },
      });
    } catch (rzpErr) {
      // Razorpay BAD_REQUEST_ERROR means our data is invalid (not a gateway outage)
      const rzpCode = rzpErr?.error?.code || '';
      const rzpDesc = rzpErr?.error?.description || rzpErr?.message || 'Unknown Razorpay error';
      console.error(`createPaymentOrder: Razorpay error [${rzpCode}] ${rzpDesc}`);
      if (rzpCode === 'BAD_REQUEST_ERROR') {
        return fail(res, 400, 'PAYMENT_REQUEST_ERROR', rzpDesc);
      }
      return fail(res, 502, 'PAYMENT_GATEWAY_ERROR', 'Could not start payment. Please try again.');
    }

    booking.payment.orderId = order.id;
    booking.payment.status = 'pending';
    await booking.save();

    res.json({ orderId: order.id, amount: order.amount, currency: order.currency, keyId: process.env.RAZORPAY_KEY_ID });
  } catch (err) {
    console.error('createPaymentOrder:', err);
    fail(res, 500, 'SERVER_ERROR', 'Could not start payment');
  }
};

// POST /api/payment/verify
export const verifyPayment = async (req, res) => {
  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature, bookingId } = req.body || {};
    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature || !bookingId) {
      return fail(res, 400, 'VALIDATION_ERROR', 'Missing payment fields');
    }
    const booking = await WebBooking.findOne({ bookingId: String(bookingId).toUpperCase() });
    if (!booking) return fail(res, 404, 'BOOKING_NOT_FOUND', 'Booking not found');
    if (booking.payment.orderId !== razorpay_order_id) {
      return fail(res, 400, 'ORDER_MISMATCH', 'Payment verification failed');
    }
    if (booking.payment.status === 'paid') {
      return res.json({ success: true, bookingId: booking.bookingId, paymentId: booking.payment.paymentId, status: 'paid' });
    }

    const expected = crypto
      .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET || '')
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest('hex');
    const a = Buffer.from(expected);
    const b = Buffer.from(String(razorpay_signature));
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      booking.payment.status = 'failed';
      await booking.save();
      return fail(res, 400, 'SIGNATURE_MISMATCH', 'Payment verification failed');
    }

    booking.payment.status = 'paid';
    booking.payment.paymentId = razorpay_payment_id;
    booking.payment.paidAmount = booking.fare.paymentOption === 'cash' ? booking.fare.total : booking.fare.paidNow;
    booking.payment.paidAt = new Date();
    // if was cash booking, upgrade to full online payment
    if (booking.fare.paymentOption === 'cash') {
      booking.fare.paymentOption = 'full';
      booking.fare.paidNow = booking.fare.total;
      booking.fare.payLater = 0;
    }
    await booking.save();
    if (booking.fare.couponCode) {
      WebCoupon.updateOne({ code: booking.fare.couponCode }, { $inc: { usedCount: 1 } }).catch(() => {});
    }

    // Fire-and-forget confirmation; failure must not affect the payment response.
    sendBookingConfirmation(booking)
      .then(async (r) => { booking.notification = r; await booking.save(); })
      .catch(() => {});

    res.json({ success: true, bookingId: booking.bookingId, paymentId: razorpay_payment_id, status: 'paid' });
  } catch (err) {
    console.error('verifyPayment:', err);
    fail(res, 500, 'SERVER_ERROR', 'Could not verify payment');
  }
};

// POST /api/payment/create-direct-order - no booking needed, just name/phone/amount
export const createDirectPaymentOrder = async (req, res) => {
  try {
    const { name, phone, email, amount } = req.body || {};
    const amountNum = Number(amount);
    if (!name || String(name).trim().length < 2) return fail(res, 400, 'VALIDATION_ERROR', 'Name is required');
    if (!phone || String(phone).replace(/\D/g, '').length < 5) return fail(res, 400, 'VALIDATION_ERROR', 'Valid phone number is required');
    if (!amountNum || amountNum < 1) return fail(res, 400, 'VALIDATION_ERROR', 'Valid amount is required');
    const amountPaise = Math.round(amountNum * 100);
    if (amountPaise < 100) return fail(res, 400, 'INVALID_AMOUNT', 'Amount must be at least ₹1');
    const rzp = getRazorpay();
    if (!rzp) return fail(res, 503, 'PAYMENT_NOT_CONFIGURED', 'Online payment is not available right now');
    let order;
    try {
      order = await rzp.orders.create({
        amount: amountPaise,
        currency: 'INR',
        receipt: 'DIRECT-' + Date.now(),
        notes: { name: String(name).trim(), phone: String(phone).replace(/\D/g, '').slice(-10), email: String(email || '') },
      });
    } catch (rzpErr) {
      const rzpCode = rzpErr?.error?.code || '';
      const rzpDesc = rzpErr?.error?.description || rzpErr?.message || 'Unknown Razorpay error';
      console.error(`createDirectPaymentOrder: Razorpay error [${rzpCode}] ${rzpDesc}`);
      if (rzpCode === 'BAD_REQUEST_ERROR') return fail(res, 400, 'PAYMENT_REQUEST_ERROR', rzpDesc);
      return fail(res, 502, 'PAYMENT_GATEWAY_ERROR', 'Could not start payment. Please try again.');
    }
    res.json({ orderId: order.id, amount: order.amount, currency: order.currency, keyId: process.env.RAZORPAY_KEY_ID });
  } catch (err) {
    console.error('createDirectPaymentOrder:', err);
    fail(res, 500, 'SERVER_ERROR', 'Could not start payment');
  }
};

// GET /api/google-reviews - real Google reviews of the business (Google Places API)
// Places returns at most 5 reviews per request. Asking in a few languages makes Google return
// different reviews, so each refresh merges them into GoogleReview (kept up to 30 days, per Google's terms).
let reviewsCache = null;
let reviewsCacheAt = 0;
const REVIEWS_CACHE_MS = 6 * 60 * 60 * 1000; // 6 hours
const REVIEW_LANGS = ['en', 'hi', 'fr', 'he']; // each of these returned reviews the others did not
const MAX_REVIEWS = 100;

const relativeTime = (date) => {
  if (!date) return '';
  const days = Math.floor((Date.now() - new Date(date).getTime()) / 86400000);
  if (days < 1) return 'today';
  if (days < 7) return days === 1 ? 'yesterday' : `${days} days ago`;
  if (days < 30) return `${Math.floor(days / 7)} week${days < 14 ? '' : 's'} ago`;
  if (days < 365) return `${Math.floor(days / 30)} month${days < 60 ? '' : 's'} ago`;
  return `${Math.floor(days / 365)} year${days < 730 ? '' : 's'} ago`;
};

const refreshGoogleReviews = async (placeId, apiKey) => {
  const results = await Promise.allSettled(
    REVIEW_LANGS.map((lang) =>
      axios({
        method: 'get',
        url: `https://places.googleapis.com/v1/places/${encodeURIComponent(placeId)}?languageCode=${lang}`,
        headers: { 'X-Goog-Api-Key': apiKey, 'X-Goog-FieldMask': 'rating,userRatingCount,reviews,googleMapsUri' },
        timeout: 8000,
      })
    )
  );
  const ok = results.filter((r) => r.status === 'fulfilled').map((r) => r.value.data);
  if (!ok.length) throw results[0].reason;

  const now = new Date();
  const ops = [];
  const seen = new Set();
  for (const data of ok) {
    for (const r of data.reviews || []) {
      if (!r.name || seen.has(r.name)) continue;
      seen.add(r.name);
      ops.push({
        updateOne: {
          filter: { reviewId: r.name },
          update: {
            $set: {
              rating: r.rating,
              text: r.originalText?.text || r.text?.text || '',
              authorName: r.authorAttribution?.displayName || 'Google user',
              authorUrl: r.authorAttribution?.uri || '',
              photoUrl: r.authorAttribution?.photoUri || '',
              reviewUrl: r.googleMapsUri || '',
              publishTime: r.publishTime ? new Date(r.publishTime) : null,
              lastSeenAt: now,
            },
          },
          upsert: true,
        },
      });
    }
  }
  if (ops.length) await GoogleReview.bulkWrite(ops, { ordered: false });
  return { rating: ok[0].rating || 0, totalReviews: ok[0].userRatingCount || 0, mapsUrl: ok[0].googleMapsUri || '' };
};

export const getGoogleReviews = async (req, res) => {
  try {
    const placeId = process.env.GOOGLE_PLACE_ID;
    const apiKey = process.env.GOOGLE_MAP_SERVER_API || process.env.GOOGLE_MAP_API;
    if (!placeId || !apiKey) return res.json({ reviews: [], rating: 0, totalReviews: 0 });

    if (reviewsCache && Date.now() - reviewsCacheAt < REVIEWS_CACHE_MS) {
      return res.json(reviewsCache);
    }

    let summary = reviewsCache ? { rating: reviewsCache.rating, totalReviews: reviewsCache.totalReviews, mapsUrl: reviewsCache.mapsUrl } : null;
    try {
      summary = await refreshGoogleReviews(placeId, apiKey);
    } catch (err) {
      // Google unreachable: keep serving what is stored.
      console.error('getGoogleReviews refresh:', err.response?.data || err.message);
    }

    const stored = await GoogleReview.find({ rating: { $gte: 4 }, text: { $ne: '' } })
      .sort({ publishTime: -1 })
      .limit(MAX_REVIEWS)
      .lean();
    const reviews = stored.map((r) => ({
      name: r.authorName,
      rating: r.rating,
      text: r.text,
      date: relativeTime(r.publishTime),
      photoUrl: r.photoUrl,
      authorUrl: r.authorUrl,
      reviewUrl: r.reviewUrl,
    }));

    reviewsCache = { reviews, rating: summary?.rating || 0, totalReviews: summary?.totalReviews || 0, mapsUrl: summary?.mapsUrl || '' };
    reviewsCacheAt = summary ? Date.now() : 0; // retry soon if Google has never answered
    res.json(reviewsCache);
  } catch (err) {
    console.error('getGoogleReviews:', err.response?.data || err.message);
    res.json({ reviews: [], rating: 0, totalReviews: 0 });
  }
};

// POST /api/notify/booking-confirmed - uses DB data only; idempotent; only for paid bookings
export const notifyBookingConfirmed = async (req, res) => {
  try {
    const booking = await WebBooking.findOne({ bookingId: String(req.body?.bookingId || '').toUpperCase() });
    if (!booking) return fail(res, 404, 'BOOKING_NOT_FOUND', 'Booking not found');
    if (booking.payment.status !== 'paid') return fail(res, 409, 'NOT_PAID', 'Booking payment is not verified');
    if (booking.notification.emailSent || booking.notification.smsSent) {
      return res.json({
        success: true, emailSent: booking.notification.emailSent, smsSent: booking.notification.smsSent, alreadySent: true,
      });
    }
    const r = await sendBookingConfirmation(booking);
    booking.notification = r;
    await booking.save();
    res.json({ success: true, emailSent: r.emailSent, smsSent: r.smsSent });
  } catch (err) {
    fail(res, 500, 'SERVER_ERROR', 'Could not send notification');
  }
};

