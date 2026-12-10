import WebCity from '../models/WebCity.js';
import WebRoute from '../models/WebRoute.js';
import WebFareRule from '../models/WebFareRule.js';
import WebBooking from '../models/WebBooking.js';
import WebAddon from '../models/WebAddon.js';
import WebFareZone from '../models/WebFareZone.js';
import WebLocalCityPricing from '../models/WebLocalCityPricing.js';
import WebPricingAudit from '../models/WebPricingAudit.js';
import { DEFAULT_LOCAL_CITIES, MAX_LOCAL_PERCENT } from '../services/webLocalPricingService.js';
import { DEFAULT_ZONES, ZONE_TRIP_TYPES, cleanKeywords, matchZone } from '../services/webZoneService.js';
import Setting from '../models/Setting.js';
import { invalidatePublicCaches } from '../services/webCache.js';
import { getTripTypeMeta } from '../services/webMeta.js';
import { TRIP_TYPES, calculateWebFare, airportSettings, airportSlab, AIRPORT_DEFAULTS } from '../services/webFareService.js';
import { uploadBase64ToR2, getPresignedUrl } from '../services/r2Service.js';
import { sendStatusUpdate, sendDriverAssignment } from '../services/webNotifyService.js';

const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const key = (s) => String(s || '').trim().toLowerCase();
const isSuper = (req) => req.superadmin?.role === 'SuperAdmin';
const forbid = (res) => res.status(403).json({ success: false, message: 'Not authorized. SuperAdmin only.' });

const handle = (fn) => async (req, res) => {
  try {
    await fn(req, res);
    if (req.method !== 'GET') invalidatePublicCaches();
  } catch (err) {
    if (err.code === 11000) return res.status(409).json({ success: false, message: 'Already exists' });
    if (err.name === 'ValidationError' || err.name === 'CastError') {
      return res.status(400).json({ success: false, message: err.message });
    }
    console.error('adminWebsite error:', err);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

const pick = (obj, fields) =>
  Object.fromEntries(fields.filter((f) => obj[f] !== undefined).map((f) => [f, obj[f]]));

// ───────── Cities ─────────
const CITY_FIELDS = ['name', 'state', 'lat', 'lng', 'isPopular', 'isActive', 'hourlyRental', 'hourlyOrder'];

const cleanCity = (body) => {
  const out = pick(body, CITY_FIELDS);
  if (out.name !== undefined) out.name = String(out.name).trim();
  if (out.state !== undefined) out.state = String(out.state).trim();
  if (out.hourlyOrder !== undefined) out.hourlyOrder = Math.max(0, Math.floor(Number(out.hourlyOrder) || 0));
  return out;
};

export const listCities = handle(async (req, res) => {
  const page = Math.max(1, Math.floor(Number(req.query.page)) || 1);
  const limit = Math.min(100, Math.max(1, Math.floor(Number(req.query.limit)) || 25));
  const { search, filter } = req.query;
  const query = {};
  if (search) query.name = new RegExp(escapeRegex(String(search)), 'i');
  if (filter === 'hourly') query.hourlyRental = true;
  if (filter === 'popular') query.isPopular = true;
  if (filter === 'inactive') query.isActive = false;

  const [total, data, all, active, popular, hourly] = await Promise.all([
    WebCity.countDocuments(query),
    WebCity.find(query).sort(filter === 'hourly' ? { hourlyOrder: 1, name: 1 } : { name: 1 }).skip((page - 1) * limit).limit(limit).lean(),
    WebCity.countDocuments(),
    WebCity.countDocuments({ isActive: true }),
    WebCity.countDocuments({ isPopular: true }),
    WebCity.countDocuments({ hourlyRental: true }),
  ]);
  res.json({ success: true, data, total, page, pages: Math.ceil(total / limit) || 1, counts: { total: all, active, popular, hourly } });
});

export const createCity = handle(async (req, res) => {
  if (!isSuper(req)) return forbid(res);
  const body = cleanCity(req.body);
  if (!body.name) return res.status(400).json({ success: false, message: 'City name is required' });
  const data = await WebCity.create(body);
  res.status(201).json({ success: true, data });
});

export const updateCity = handle(async (req, res) => {
  if (!isSuper(req)) return forbid(res);
  const body = cleanCity(req.body);
  if (body.name === '') return res.status(400).json({ success: false, message: 'City name is required' });
  const data = await WebCity.findByIdAndUpdate(req.params.id, body, { returnDocument: 'after', runValidators: true });
  if (!data) return res.status(404).json({ success: false, message: 'City not found' });
  res.json({ success: true, data });
});

export const deleteCity = handle(async (req, res) => {
  if (!isSuper(req)) return forbid(res);
  const data = await WebCity.findByIdAndDelete(req.params.id);
  if (!data) return res.status(404).json({ success: false, message: 'City not found' });
  res.json({ success: true, message: 'City deleted' });
});

// ───────── Routes (distances) ─────────
export const listRoutes = handle(async (req, res) => {
  const { search, page = 1, limit = 20 } = req.query;
  const filter = search
    ? { $or: [{ from: new RegExp(escapeRegex(String(search)), 'i') }, { to: new RegExp(escapeRegex(String(search)), 'i') }] }
    : {};
  const total = await WebRoute.countDocuments(filter);
  const data = await WebRoute.find(filter).sort({ updatedAt: -1 }).skip((page - 1) * limit).limit(Number(limit));
  res.json({ success: true, data, total, page: Number(page), pages: Math.ceil(total / limit) || 1 });
});

export const createRoute = handle(async (req, res) => {
  if (!isSuper(req)) return forbid(res);
  const { from, to, distanceKm, durationMins, isActive } = req.body;
  if (!from || !to || key(from) === key(to)) {
    return res.status(400).json({ success: false, message: 'Valid, different from/to cities are required' });
  }
  const reverse = await WebRoute.findOne({ fromKey: key(to), toKey: key(from) });
  if (reverse) return res.status(409).json({ success: false, message: 'Reverse route already exists (routes work both ways)' });
  const data = await WebRoute.create({
    from: from.trim(), to: to.trim(), fromKey: key(from), toKey: key(to),
    distanceKm, durationMins, isActive, source: 'admin',
  });
  res.status(201).json({ success: true, data });
});

export const updateRoute = handle(async (req, res) => {
  if (!isSuper(req)) return forbid(res);
  const update = pick(req.body, ['distanceKm', 'durationMins', 'isActive']);
  update.source = 'admin'; // editing an auto-cached route makes it an admin-owned value
  const data = await WebRoute.findByIdAndUpdate(req.params.id, update, { returnDocument: 'after', runValidators: true });
  if (!data) return res.status(404).json({ success: false, message: 'Route not found' });
  res.json({ success: true, data });
});

export const deleteRoute = handle(async (req, res) => {
  if (!isSuper(req)) return forbid(res);
  const data = await WebRoute.findByIdAndDelete(req.params.id);
  if (!data) return res.status(404).json({ success: false, message: 'Route not found' });
  res.json({ success: true, message: 'Route deleted' });
});

// ───────── Fare rules ─────────
const FARE_FIELDS = [
  'vehicleType', 'name', 'model', 'seats', 'fuelType', 'bags', 'rating', 'imageUrl', 'perKmOneway', 'perKmRound', 'perKmRoundExtra', 'minKmOneway',
  'minKmPerDay', 'driverAllowance', 'driverAllowancePerDay', 'airport', 'gstPercent', 'packages', 'sortOrder', 'isActive',
];

export const listFareRules = handle(async (req, res) => {
  const rules = await WebFareRule.find().sort({ sortOrder: 1, perKmOneway: 1 }).lean();
  const data = await Promise.all(rules.map(async (r) => ({ ...r, imageUrl: await getPresignedUrl(r.imageUrl) })));
  res.json({ success: true, data });
});

// Uploaded vehicle images arrive as base64 data URLs; store them on R2 and keep only the URL.
const withUploadedImage = async (body) => {
  const fields = pick(body, FARE_FIELDS);
  if (fields.imageUrl && fields.imageUrl.startsWith('data:image')) {
    fields.imageUrl = await uploadBase64ToR2(fields.imageUrl, 'vehicle-type');
  } else if (fields.imageUrl && fields.imageUrl.includes('X-Amz-Signature')) {
    // The dashboard sends back the presigned URL it was given; store the permanent object URL instead.
    const bucket = process.env.R2_BUCKET || 'advmenngo';
    const publicUrl = process.env.R2_PUBLIC_URL || 'https://pub-advmenngo.r2.dev';
    const path = decodeURIComponent(new URL(fields.imageUrl).pathname.slice(1));
    fields.imageUrl = `${publicUrl}/${path.startsWith(`${bucket}/`) ? path.slice(bucket.length + 1) : path}`;
  }
  return fields;
};

export const createFareRule = handle(async (req, res) => {
  if (!isSuper(req)) return forbid(res);
  const data = await WebFareRule.create(await withUploadedImage(req.body));
  res.status(201).json({ success: true, data });
});

export const updateFareRule = handle(async (req, res) => {
  if (!isSuper(req)) return forbid(res);
  const fields = await withUploadedImage(req.body);
  if (fields.airport && typeof fields.airport === 'object') {
    // Merge, so a client that sends only some airport fields never wipes the rest (e.g. the minimum fare).
    const current = await WebFareRule.findById(req.params.id).select('airport').lean();
    if (!current) return res.status(404).json({ success: false, message: 'Fare rule not found' });
    fields.airport = { ...(current.airport || {}), ...fields.airport };
  }
  const data = await WebFareRule.findByIdAndUpdate(req.params.id, fields, { returnDocument: 'after', runValidators: true });
  if (!data) return res.status(404).json({ success: false, message: 'Fare rule not found' });
  res.json({ success: true, data });
});

export const deleteFareRule = handle(async (req, res) => {
  if (!isSuper(req)) return forbid(res);
  const data = await WebFareRule.findByIdAndDelete(req.params.id);
  if (!data) return res.status(404).json({ success: false, message: 'Fare rule not found' });
  res.json({ success: true, message: 'Fare rule deleted' });
});

// ───────── Airport pricing (minimum fare + distance slabs) ─────────
// Standard minimum fares from the pricing brief (Sedan ₹1,200 … Tempo Traveller ₹6,500). The dashboard offers
// them as a starting point; nothing is saved until the admin presses Save.
const STANDARD_AIRPORT_MIN_FARES = [
  { match: /tempo/, label: 'Tempo Traveller', minFare: 6500 },
  { match: /hycross/, label: 'Innova Hycross', minFare: 2500 },
  { match: /crysta|innova/, label: 'Innova Crysta', minFare: 2200 },
  { match: /ertiga/, label: 'Ertiga', minFare: 1500 },
  { match: /sedan|dzire|etios/, label: 'Sedan', minFare: 1200 },
];
const standardMinFare = (rule) => {
  const key = `${rule.vehicleType} ${rule.name}`.toLowerCase();
  return STANDARD_AIRPORT_MIN_FARES.find((s) => s.match.test(key))?.minFare ?? null;
};

// Example distances: inside the minimum, just above it, the upper edge and just past it.
const airportExampleKm = (s) => [...new Set([5, s.minFareKm, 20, 50, ...(s.slabMaxKm > 0 ? [s.slabMaxKm, s.slabMaxKm + 1] : [300])])]
  .filter((k) => k > 0).sort((a, b) => a - b);

const airportRow = (r) => {
  const s = airportSettings(r);
  return {
    _id: r._id,
    vehicleType: r.vehicleType,
    name: r.name,
    isActive: r.isActive !== false,
    basicRate: Number(r.perKmOneway) || 0,
    gstPercent: Number(r.gstPercent) || 0,
    airport: { minFare: s.minFare, minFareKm: s.minFareKm, slabMaxKm: s.slabMaxKm, perKm: Number(r.airport?.perKm) || 0, driverAllowance: s.driverAllowance, pickupFee: s.pickupFee, dropFee: s.dropFee },
    effectiveRate: s.perKm,
    standardMinFare: standardMinFare(r),
    // Customer totals (incl. GST) for a drop to the airport, from the same engine the website uses.
    examples: airportExampleKm(s).map((km) => {
      const f = calculateWebFare(r, { distanceKm: km, tripType: 'airport', airportDir: 'to' });
      return { km, slab: airportSlab(s, km), baseFare: f.baseFare, total: f.total };
    }),
  };
};

export const getAirportPricing = handle(async (req, res) => {
  const rules = await WebFareRule.find().sort({ sortOrder: 1, perKmOneway: 1 }).lean();
  res.json({
    success: true,
    data: rules.map(airportRow),
    meta: { defaults: AIRPORT_DEFAULTS, standard: STANDARD_AIRPORT_MIN_FARES.map(({ label, minFare }) => ({ label, minFare })) },
  });
});

const isWhole = (v, lo, hi) => Number.isInteger(Number(v)) && v !== '' && v !== null && Number(v) >= lo && Number(v) <= hi;
const isAmount = (v, lo, hi) => v !== '' && v !== null && Number.isFinite(Number(v)) && Number(v) >= lo && Number(v) <= hi;

// Saves the km slabs (same for every vehicle) and each vehicle's minimum fare and airport extras.
export const saveAirportPricing = handle(async (req, res) => {
  if (!isSuper(req)) return forbid(res);
  const { minFareKm, slabMaxKm, vehicles } = req.body || {};
  const problems = [];
  if (!isWhole(minFareKm, 1, 100)) problems.push('Minimum fare distance must be a whole number of km from 1 to 100');
  if (!isWhole(slabMaxKm, 0, 5000)) problems.push('Upper limit must be a whole number of km from 0 to 5000 (0 = no limit)');
  else if (Number(slabMaxKm) > 0 && Number(slabMaxKm) <= Number(minFareKm)) problems.push('Upper limit must be more than the minimum fare distance');
  if (!Array.isArray(vehicles) || !vehicles.length || vehicles.length > 50) problems.push('vehicles must be a list');
  if (problems.length) return res.status(400).json({ success: false, message: problems.join('. ') });

  const rules = await WebFareRule.find().select('_id name').lean();
  const known = new Map(rules.map((r) => [String(r._id), r.name]));
  const updates = [];
  for (const v of vehicles) {
    const name = known.get(String(v?.id));
    if (!name) return res.status(400).json({ success: false, message: 'Unknown vehicle in the list. Reload the page and try again.' });
    const bad = [];
    if (!isAmount(v.minFare, 0, 100000)) bad.push('minimum fare (₹0–₹1,00,000)');
    if (!isAmount(v.perKm ?? 0, 0, 1000)) bad.push('airport rate (₹0–₹1,000/km)');
    for (const k of ['driverAllowance', 'pickupFee', 'dropFee']) if (!isAmount(v[k] ?? 0, 0, 20000)) bad.push(`${k} (₹0–₹20,000)`);
    if (bad.length) return res.status(400).json({ success: false, message: `${name}: check ${bad.join(', ')}` });
    updates.push({
      updateOne: {
        filter: { _id: v.id },
        update: { $set: {
          'airport.minFare': Math.round(Number(v.minFare)),
          'airport.perKm': Math.round(Number(v.perKm || 0) * 10) / 10,
          'airport.driverAllowance': Math.round(Number(v.driverAllowance || 0)),
          'airport.pickupFee': Math.round(Number(v.pickupFee || 0)),
          'airport.dropFee': Math.round(Number(v.dropFee || 0)),
        } },
      },
    });
  }
  if (updates.length) await WebFareRule.bulkWrite(updates);
  // The km slabs are one setting for the whole fleet.
  await WebFareRule.updateMany({}, { $set: { 'airport.minFareKm': Number(minFareKm), 'airport.slabMaxKm': Number(slabMaxKm) } });
  const saved = await WebFareRule.find().sort({ sortOrder: 1, perKmOneway: 1 }).lean();
  res.json({ success: true, message: 'Airport pricing saved', data: saved.map(airportRow) });
});

// What a customer is charged for one airport trip, per vehicle, with the saved settings.
export const previewAirportPricing = handle(async (req, res) => {
  const km = Number(req.body?.distanceKm);
  const dir = req.body?.airportDir === 'from' ? 'from' : 'to';
  if (!Number.isFinite(km) || km < 0 || km > 6000) return res.status(400).json({ success: false, message: 'Enter a distance from 0 to 6000 km' });
  const rules = await WebFareRule.find({ isActive: true }).sort({ sortOrder: 1, perKmOneway: 1 }).lean();
  const data = rules.map((r) => {
    const f = calculateWebFare(r, { distanceKm: km, tripType: 'airport', airportDir: dir });
    return { vehicleType: r.vehicleType, name: r.name, ...f };
  });
  res.json({ success: true, data });
});

// ───────── Pricing audit log ─────────
const adminOf = (req) => ({
  id: String(req.superadmin?._id || ''),
  name: req.superadmin?.name || '',
  email: req.superadmin?.email || '',
  role: req.superadmin?.role || '',
});
const adminLabel = (req) => req.superadmin?.name || req.superadmin?.email || 'Admin';

/** Records one pricing change. A failed write is logged but never blocks the change itself. */
const auditPricing = (req, entry) =>
  WebPricingAudit.create({ ...entry, by: adminOf(req) }).catch((err) => console.error('pricing audit:', err.message));

export const listPricingAudit = handle(async (req, res) => {
  const filter = req.query.area ? { area: String(req.query.area) } : {};
  const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 50));
  const data = await WebPricingAudit.find(filter).sort({ createdAt: -1 }).limit(limit).lean();
  res.json({ success: true, data });
});

// ───────── Local / Hourly city-wise pricing ─────────
const LOCAL_AREA = 'local_city_pricing';
const pctOk = (v) => v !== '' && v !== null && v !== undefined && Number.isFinite(Number(v)) && Number(v) >= 0 && Number(v) <= MAX_LOCAL_PERCENT;
const pct1 = (v) => Math.round(Number(v) * 10) / 10;
const localSnapshot = (doc) => (doc ? { percent: doc.percent, isActive: doc.isActive, note: doc.note || '' } : null);

// Sample package prices so the dashboard can show "₹2,200 → ₹2,970" for each vehicle.
const samplePackages = (rules) =>
  rules.filter((r) => r.packages?.length).map((r) => ({
    vehicleType: r.vehicleType,
    name: r.name,
    packages: r.packages.map((p) => ({ label: p.label, price: p.price, extraKmRate: p.extraKmRate, extraHourRate: p.extraHourRate })),
  }));

export const getLocalCityPricingAdmin = handle(async (req, res) => {
  const [setting, items, hourlyCities, rules] = await Promise.all([
    Setting.findOne().select('webLocalCityPricingEnabled').lean(),
    WebLocalCityPricing.find().populate('city', 'name state isActive hourlyRental').sort({ createdAt: 1 }).lean(),
    WebCity.find({ hourlyRental: true }).select('name state isActive').sort({ hourlyOrder: 1, name: 1 }).lean(),
    WebFareRule.find({ isActive: true }).sort({ sortOrder: 1, perKmOneway: 1 }).lean(),
  ]);
  const usage = await WebBooking.aggregate([
    { $match: { 'fare.citySurcharge.cityId': { $in: items.map((i) => String(i.city?._id || i.city)) } } },
    { $group: { _id: '$fare.citySurcharge.cityId', bookings: { $sum: 1 }, amount: { $sum: '$fare.citySurcharge.amount' } } },
  ]);
  const used = new Map(usage.map((u) => [u._id, u]));
  const priced = new Set(items.map((i) => String(i.city?._id || i.city)));
  res.json({
    success: true,
    enabled: setting?.webLocalCityPricingEnabled !== false,
    data: items.map((i) => {
      const c = i.city && typeof i.city === 'object' ? i.city : null;
      const id = String(c?._id || i.city);
      return {
        _id: i._id,
        cityId: id,
        cityName: c?.name || '(deleted city)',
        state: c?.state || '',
        // A pricing row only works while its city is active and offered for Hourly Rentals.
        cityLive: !!(c && c.isActive !== false && c.hourlyRental),
        percent: i.percent,
        isActive: i.isActive,
        note: i.note || '',
        updatedAt: i.updatedAt,
        updatedBy: i.updatedBy || '',
        usage: { bookings: used.get(id)?.bookings || 0, amount: used.get(id)?.amount || 0 },
      };
    }),
    availableCities: hourlyCities.filter((c) => !priced.has(String(c._id))).map((c) => ({ _id: c._id, name: c.name, state: c.state || '', isActive: c.isActive !== false })),
    vehicles: samplePackages(rules),
    meta: { maxPercent: MAX_LOCAL_PERCENT, defaults: DEFAULT_LOCAL_CITIES },
  });
});

export const setLocalCityPricingEnabled = handle(async (req, res) => {
  if (!isSuper(req)) return forbid(res);
  const enabled = req.body?.enabled;
  if (typeof enabled !== 'boolean') return res.status(400).json({ success: false, message: 'enabled must be true or false' });
  const before = await Setting.findOne().select('webLocalCityPricingEnabled').lean();
  await Setting.findOneAndUpdate({}, { $set: { webLocalCityPricingEnabled: enabled } }, { upsert: true, setDefaultsOnInsert: true });
  auditPricing(req, { area: LOCAL_AREA, action: enabled ? 'enable' : 'disable', label: 'All cities', before: { enabled: before?.webLocalCityPricingEnabled !== false }, after: { enabled } });
  res.json({ success: true, enabled });
});

export const createLocalCityPricing = handle(async (req, res) => {
  if (!isSuper(req)) return forbid(res);
  const { cityId, percent, isActive = true, note = '' } = req.body || {};
  if (!pctOk(percent)) return res.status(400).json({ success: false, message: `Percentage must be from 0 to ${MAX_LOCAL_PERCENT}` });
  const city = cityId && /^[a-f0-9]{24}$/i.test(String(cityId)) ? await WebCity.findById(cityId).lean() : null;
  if (!city) return res.status(400).json({ success: false, message: 'Choose a city from the list' });
  if (!city.hourlyRental) return res.status(400).json({ success: false, message: `${city.name} is not an Hourly Rentals city. Turn on Hourly Rentals for it in Cities first.` });
  if (await WebLocalCityPricing.exists({ city: city._id })) return res.status(409).json({ success: false, message: `${city.name} already has city pricing` });
  const doc = await WebLocalCityPricing.create({ city: city._id, percent: pct1(percent), isActive: !!isActive, note: String(note).slice(0, 200), updatedBy: adminLabel(req) });
  auditPricing(req, { area: LOCAL_AREA, action: 'create', entityId: String(city._id), label: city.name, after: localSnapshot(doc) });
  res.status(201).json({ success: true, data: doc });
});

export const updateLocalCityPricing = handle(async (req, res) => {
  if (!isSuper(req)) return forbid(res);
  const doc = await WebLocalCityPricing.findById(req.params.id).populate('city', 'name');
  if (!doc) return res.status(404).json({ success: false, message: 'City pricing not found' });
  const { percent, isActive, note } = req.body || {};
  if (percent !== undefined && !pctOk(percent)) return res.status(400).json({ success: false, message: `Percentage must be from 0 to ${MAX_LOCAL_PERCENT}` });
  const before = localSnapshot(doc);
  if (percent !== undefined) doc.percent = pct1(percent);
  if (isActive !== undefined) doc.isActive = !!isActive;
  if (note !== undefined) doc.note = String(note).slice(0, 200);
  doc.updatedBy = adminLabel(req);
  await doc.save();
  const after = localSnapshot(doc);
  if (JSON.stringify(before) !== JSON.stringify(after)) {
    auditPricing(req, { area: LOCAL_AREA, action: 'update', entityId: String(doc.city?._id || doc.city), label: doc.city?.name || '', before, after });
  }
  res.json({ success: true, data: doc });
});

export const deleteLocalCityPricing = handle(async (req, res) => {
  if (!isSuper(req)) return forbid(res);
  const doc = await WebLocalCityPricing.findById(req.params.id).populate('city', 'name');
  if (!doc) return res.status(404).json({ success: false, message: 'City pricing not found' });
  await doc.deleteOne();
  auditPricing(req, { area: LOCAL_AREA, action: 'delete', entityId: String(doc.city?._id || doc.city), label: doc.city?.name || '', before: localSnapshot(doc) });
  res.json({ success: true, message: 'City pricing removed' });
});

// Adds the brief's cities (Udaipur, Jodhpur, Jaisalmer, Amritsar, Lucknow at 35%) that are missing; never changes existing ones.
const seedLocalCities = async (req) => {
  const added = [];
  const skipped = [];
  for (const d of DEFAULT_LOCAL_CITIES) {
    const city = await WebCity.findOne({ name: d.name }).collation({ locale: 'en', strength: 2 }).lean();
    if (!city || !city.hourlyRental) { skipped.push(d.name); continue; }
    if (await WebLocalCityPricing.exists({ city: city._id })) continue;
    const doc = await WebLocalCityPricing.create({ city: city._id, percent: d.percent, isActive: true, updatedBy: req ? adminLabel(req) : 'system' });
    if (req) auditPricing(req, { area: LOCAL_AREA, action: 'seed', entityId: String(city._id), label: city.name, after: localSnapshot(doc) });
    added.push(city.name);
  }
  return { added, skipped };
};

export const seedLocalCityPricing = handle(async (req, res) => {
  if (!isSuper(req)) return forbid(res);
  const { added, skipped } = await seedLocalCities(req);
  const parts = [added.length ? `Added ${added.join(', ')}` : 'All default cities already have pricing'];
  if (skipped.length) parts.push(`${skipped.join(', ')} not found as Hourly Rentals cities`);
  res.json({ success: true, message: parts.join('. '), data: { added, skipped } });
});

// ───────── Inclusions / exclusions (policies) ─────────
const POLICY_KINDS = ['included', 'excluded'];

const toPolicy = (p) => ({ kind: p.kind, text: p.text || p.title || '', tripTypes: p.tripTypes || [] });

export const getPolicies = handle(async (req, res) => {
  const setting = await Setting.findOne().lean();
  res.json({ success: true, data: (setting?.webPolicies || []).map(toPolicy) });
});

// Replaces the whole list; the order given is the order customers see.
export const savePolicies = handle(async (req, res) => {
  if (!isSuper(req)) return forbid(res);
  const input = req.body?.policies;
  if (!Array.isArray(input) || input.length > 60) {
    return res.status(400).json({ success: false, message: 'policies must be a list of at most 60 items' });
  }
  const clean = [];
  for (const [i, p] of input.entries()) {
    const text = String(p?.text || '').trim();
    if (!text || text.length > 200) return res.status(400).json({ success: false, message: `Item ${i + 1}: text is required (max 200 characters)` });
    if (!POLICY_KINDS.includes(p?.kind)) return res.status(400).json({ success: false, message: `Item ${i + 1}: kind must be included or excluded` });
    const tripTypes = [...new Set(Array.isArray(p?.tripTypes) ? p.tripTypes : [])];
    if (tripTypes.some((t) => !TRIP_TYPES.includes(t))) return res.status(400).json({ success: false, message: `Item ${i + 1}: unknown trip type` });
    clean.push({ kind: p.kind, title: text.slice(0, 80), text, tripTypes });
  }
  await Setting.findOneAndUpdate({}, { $set: { webPolicies: clean } }, { upsert: true, setDefaultsOnInsert: true });
  res.json({ success: true, data: clean.map(toPolicy) });
});

// ───────── Payment & cancellation settings (what customers see at checkout) ─────────
const toPaymentSettings = (s) => ({
  partPaymentPercent: s?.webPartPaymentPercent ?? 15,
  freeCancelMinutes: s?.webFreeCancelMinutes ?? 60,
  cashToDriverEnabled: s?.webCashToDriverEnabled !== false,
  cashMaxOpenBookings: s?.webCashMaxOpenBookings ?? 3,
});

export const getPaymentSettings = handle(async (req, res) => {
  res.json({ success: true, data: toPaymentSettings(await Setting.findOne().lean()) });
});

const intInRange = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;

export const savePaymentSettings = handle(async (req, res) => {
  if (!isSuper(req)) return forbid(res);
  const { partPaymentPercent, freeCancelMinutes, cashToDriverEnabled, cashMaxOpenBookings } = req.body || {};
  const problems = [];
  if (!intInRange(partPaymentPercent, 1, 100)) problems.push('Part payment must be a whole number from 1 to 100');
  if (!intInRange(freeCancelMinutes, 0, 10080)) problems.push('Free cancellation window must be 0 to 10080 minutes (7 days)');
  if (typeof cashToDriverEnabled !== 'boolean') problems.push('Pay to driver must be on or off');
  if (!intInRange(cashMaxOpenBookings, 1, 20)) problems.push('Open pay-to-driver bookings per mobile must be 1 to 20');
  if (problems.length) return res.status(400).json({ success: false, message: problems.join('. ') });

  const saved = await Setting.findOneAndUpdate(
    {},
    { $set: { webPartPaymentPercent: partPaymentPercent, webFreeCancelMinutes: freeCancelMinutes, webCashToDriverEnabled: cashToDriverEnabled, webCashMaxOpenBookings: cashMaxOpenBookings } },
    { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true }
  ).lean();
  res.json({ success: true, data: toPaymentSettings(saved) });
});

// Names of the trip types, so admin screens do not hard-code them.
export const getWebMeta = handle(async (req, res) => {
  res.json({ success: true, data: { tripTypes: getTripTypeMeta() } });
});

// ───────── Journey add-ons (checkout extras) ─────────
const ADDON_FIELDS = ['code', 'title', 'price', 'unit', 'badge', 'tripTypes', 'sortOrder', 'isActive'];

export const listAddons = handle(async (req, res) => {
  const data = await WebAddon.find().sort({ sortOrder: 1, createdAt: 1 }).lean();
  res.json({ success: true, data });
});

export const createAddon = handle(async (req, res) => {
  if (!isSuper(req)) return forbid(res);
  const data = await WebAddon.create(pick(req.body, ADDON_FIELDS));
  res.status(201).json({ success: true, data });
});

export const updateAddon = handle(async (req, res) => {
  if (!isSuper(req)) return forbid(res);
  const data = await WebAddon.findByIdAndUpdate(req.params.id, pick(req.body, ADDON_FIELDS), { returnDocument: 'after', runValidators: true });
  if (!data) return res.status(404).json({ success: false, message: 'Add-on not found' });
  res.json({ success: true, data });
});

export const deleteAddon = handle(async (req, res) => {
  if (!isSuper(req)) return forbid(res);
  const data = await WebAddon.findByIdAndDelete(req.params.id);
  if (!data) return res.status(404).json({ success: false, message: 'Add-on not found' });
  res.json({ success: true, message: 'Add-on deleted' });
});

// ───────── Fare zones (destination surcharges, e.g. Char Dham +70%) ─────────
const ZONE_FIELDS = ['code', 'name', 'group', 'keywords', 'surchargePercent', 'tripTypes', 'vehicleTypes', 'note', 'sortOrder', 'isActive'];
const zoneError = (message) => Object.assign(new Error(message), { name: 'ValidationError' });

// Validates and cleans an admin's zone input. `partial` = an update that may send only some fields.
const cleanZone = async (body, { partial = false, id = null } = {}) => {
  const out = pick(body || {}, ZONE_FIELDS);
  if (out.code !== undefined || !partial) {
    out.code = String(out.code || out.name || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
    if (!out.code) throw zoneError('Zone code is required');
  }
  if (out.name !== undefined || !partial) {
    out.name = String(out.name || '').trim().slice(0, 80);
    if (!out.name) throw zoneError('Zone name is required');
  }
  if (out.group !== undefined) out.group = String(out.group).trim().slice(0, 40);
  if (out.note !== undefined) out.note = String(out.note).trim().slice(0, 300);
  if (out.keywords !== undefined || !partial) {
    out.keywords = cleanKeywords(out.keywords);
    if (out.keywords.length === 0) throw zoneError('Add at least one place keyword (e.g. kedarnath)');
  }
  if (out.surchargePercent !== undefined || !partial) {
    const pct = Number(out.surchargePercent);
    if (!Number.isFinite(pct) || pct < 0 || pct > 500) throw zoneError('Surcharge must be between 0% and 500%');
    out.surchargePercent = Math.round(pct * 10) / 10;
  }
  if (out.tripTypes !== undefined) {
    const list = [...new Set((Array.isArray(out.tripTypes) ? out.tripTypes : []).map(String))];
    if (list.some((t) => !ZONE_TRIP_TYPES.includes(t))) throw zoneError(`Trip types must be ${ZONE_TRIP_TYPES.join(', ')}`);
    out.tripTypes = list.length === ZONE_TRIP_TYPES.length ? [] : list; // all = no restriction
  }
  if (out.vehicleTypes !== undefined) {
    const list = [...new Set((Array.isArray(out.vehicleTypes) ? out.vehicleTypes : []).map((v) => String(v).toLowerCase().trim()).filter(Boolean))];
    if (list.length) {
      const known = await WebFareRule.find({ vehicleType: { $in: list } }).distinct('vehicleType');
      const unknown = list.filter((v) => !known.includes(v));
      if (unknown.length) throw zoneError(`Unknown vehicle type: ${unknown.join(', ')}`);
    }
    out.vehicleTypes = list;
  }
  if (out.sortOrder !== undefined) out.sortOrder = Math.max(0, Math.floor(Number(out.sortOrder) || 0));
  if (out.isActive !== undefined) out.isActive = Boolean(out.isActive);

  // A keyword may belong to one zone only, otherwise the same place would be priced by two rules.
  if (out.keywords?.length) {
    const others = await WebFareZone.find(id ? { _id: { $ne: id } } : {}).lean();
    for (const k of out.keywords) {
      const clash = others.find((z) => (z.keywords || []).includes(k));
      if (clash) throw zoneError(`"${k}" is already a keyword of ${clash.name}`);
    }
  }
  return out;
};

export const listFareZones = handle(async (req, res) => {
  const data = await WebFareZone.find().sort({ sortOrder: 1, createdAt: 1 }).lean();
  // Bookings priced by each zone, so admins can see a rule is being used before changing it.
  const usage = await WebBooking.aggregate([
    { $match: { 'fare.surcharge.zoneCode': { $in: data.map((z) => z.code) } } },
    { $group: { _id: '$fare.surcharge.zoneCode', bookings: { $sum: 1 }, amount: { $sum: '$fare.surcharge.amount' } } },
  ]);
  const byCode = Object.fromEntries(usage.map((u) => [u._id, { bookings: u.bookings, amount: u.amount }]));
  res.json({
    success: true,
    data: data.map((z) => ({ ...z, usage: byCode[z.code] || { bookings: 0, amount: 0 } })),
    meta: { tripTypes: ZONE_TRIP_TYPES, defaults: DEFAULT_ZONES.map((z) => z.code) },
  });
});

export const createFareZone = handle(async (req, res) => {
  if (!isSuper(req)) return forbid(res);
  const data = await WebFareZone.create(await cleanZone(req.body));
  res.status(201).json({ success: true, data });
});

export const updateFareZone = handle(async (req, res) => {
  if (!isSuper(req)) return forbid(res);
  const update = await cleanZone(req.body, { partial: true, id: req.params.id });
  delete update.code; // the code is the zone's stable id (stored on bookings)
  const data = await WebFareZone.findByIdAndUpdate(req.params.id, update, { returnDocument: 'after', runValidators: true });
  if (!data) return res.status(404).json({ success: false, message: 'Fare zone not found' });
  res.json({ success: true, data });
});

export const deleteFareZone = handle(async (req, res) => {
  if (!isSuper(req)) return forbid(res);
  const data = await WebFareZone.findByIdAndDelete(req.params.id);
  if (!data) return res.status(404).json({ success: false, message: 'Fare zone not found' });
  res.json({ success: true, message: 'Fare zone deleted. Existing bookings keep their price.' });
});

// Adds any of the four Char Dham zones that do not exist yet (never overwrites an admin's edits).
const seedDefaultZones = async () => {
  let added = 0;
  for (const z of DEFAULT_ZONES) {
    if (!(await WebFareZone.exists({ code: z.code }))) { await WebFareZone.create(z); added++; }
  }
  return added;
};

export const seedFareZones = handle(async (req, res) => {
  if (!isSuper(req)) return forbid(res);
  const added = await seedDefaultZones();
  res.json({ success: true, message: added ? `Added ${added} Char Dham zone${added > 1 ? 's' : ''}` : 'All Char Dham zones already exist', data: { added } });
});

// POST /fare-zones/preview { from, to, stop, tripType, distanceKm } - which zone applies and each vehicle's fare,
// so an admin can check a rule before customers see it. Uses the saved zones, including hidden ones if asked.
export const previewFareZone = handle(async (req, res) => {
  const { from = '', to = '', stop = '', tripType = 'oneway', distanceKm = 0, days = 1, includeHidden = false } = req.body || {};
  const zones = await WebFareZone.find(includeHidden ? {} : { isActive: true }).lean();
  const rules = await WebFareRule.find({ isActive: true }).sort({ sortOrder: 1, perKmOneway: 1 }).lean();
  const dist = Math.min(6000, Math.max(0, Number(distanceKm) || 0));
  const vehicles = rules.map((rule) => {
    const hit = matchZone(zones.map((z) => ({ ...z, isActive: true })), { from, to, stop, tripType, vehicleType: rule.vehicleType });
    const opts = { distanceKm: dist, tripType, days, airportDir: tripType === 'airport' ? 'to' : '' };
    let normal = null;
    let zoned = null;
    try {
      normal = calculateWebFare(rule, opts);
      zoned = calculateWebFare(rule, { ...opts, surchargePercent: hit?.percent || 0 });
    } catch { /* e.g. no package for this vehicle */ }
    return {
      vehicleType: rule.vehicleType, name: rule.name,
      zone: hit ? { code: hit.zone.code, name: hit.zone.name, percent: hit.percent, matchedPlace: hit.matchedPlace, matchedKeyword: hit.matchedKeyword } : null,
      normalTotal: normal?.total ?? null, total: zoned?.total ?? null, perKm: zoned?.perKmAfter ?? null,
    };
  });
  res.json({ success: true, data: { vehicles } });
});

// ───────── Bookings ─────────
export const listWebBookings = handle(async (req, res) => {
  const { status, payment, search, page = 1, limit = 15, dateField = 'trip', from, to } = req.query;
  const filter = {};
  if (status && status !== 'all') filter.status = status;
  // Date range (YYYY-MM-DD, inclusive). "trip" = the day of travel (stored as a plain date string);
  // "booked" = the day the booking was made, using India time (IST, UTC+5:30) day boundaries.
  const isDay = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));
  if (isDay(from) || isDay(to)) {
    if (dateField === 'booked') {
      const range = {};
      if (isDay(from)) range.$gte = new Date(`${from}T00:00:00+05:30`);
      if (isDay(to)) range.$lte = new Date(`${to}T23:59:59.999+05:30`);
      filter.createdAt = range;
    } else {
      const range = {};
      if (isDay(from)) range.$gte = from;
      if (isDay(to)) range.$lte = to;
      filter['trip.date'] = range;
    }
  }
  if (payment && payment !== 'all') filter['payment.status'] = payment;
  if (search) {
    const rx = new RegExp(escapeRegex(String(search)), 'i');
    filter.$or = [{ bookingId: rx }, { 'passenger.name': rx }, { 'passenger.mobile': rx }, { 'trip.from': rx }, { 'trip.to': rx }];
  }
  const total = await WebBooking.countDocuments(filter);
  const data = await WebBooking.find(filter).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(Number(limit))
    .populate('assignedPartner', 'name phone vehicleNumber');
  res.json({ success: true, data, total, page: Number(page), pages: Math.ceil(total / limit) || 1 });
});

export const getWebBooking = handle(async (req, res) => {
  const data = await WebBooking.findOne({ bookingId: req.params.bookingId.toUpperCase() }).populate('assignedPartner', 'name phone vehicleNumber');
  if (!data) return res.status(404).json({ success: false, message: 'Booking not found' });
  res.json({ success: true, data });
});

const STATUSES = ['confirmed', 'assigned', 'in_progress', 'completed', 'cancelled'];

export const updateWebBookingStatus = handle(async (req, res) => {
  const { status, cancelReason, adminNote, assignedPartner, assignedDriver } = req.body;
  const booking = await WebBooking.findOne({ bookingId: req.params.bookingId.toUpperCase() });
  if (!booking) return res.status(404).json({ success: false, message: 'Booking not found' });

  // Driver details entered by the admin (name + 10-digit mobile are required; driver email is optional but needed to mail the driver).
  let driverChanged = false;
  if (assignedDriver !== undefined) {
    const d = {
      name: String(assignedDriver?.name || '').trim().slice(0, 80),
      phone: String(assignedDriver?.phone || '').replace(/\D/g, '').slice(-10),
      email: String(assignedDriver?.email || '').trim().toLowerCase().slice(0, 120),
      vehicleNumber: String(assignedDriver?.vehicleNumber || '').trim().toUpperCase().slice(0, 20),
      vehicleModel: String(assignedDriver?.vehicleModel || '').trim().slice(0, 60),
    };
    if (!d.name) return res.status(400).json({ success: false, message: 'Driver name is required' });
    if (d.phone.length !== 10) return res.status(400).json({ success: false, message: 'Enter a valid 10-digit driver mobile number' });
    if (d.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(d.email)) return res.status(400).json({ success: false, message: 'Enter a valid driver email address' });
    const prev = booking.assignedDriver || {};
    driverChanged = ['name', 'phone', 'email', 'vehicleNumber', 'vehicleModel'].some((k) => (prev[k] || '') !== d[k]);
    booking.assignedDriver = { ...d, assignedAt: driverChanged || !prev.assignedAt ? new Date() : prev.assignedAt };
  }

  let statusChanged = false;
  if (status !== undefined) {
    if (!STATUSES.includes(status)) return res.status(400).json({ success: false, message: 'Invalid status' });
    statusChanged = booking.status !== status;
    if (statusChanged) booking.statusHistory.push({ status, at: new Date() });
    booking.status = status;
    if (status === 'cancelled') booking.cancelReason = cancelReason || '';
  }
  if (adminNote !== undefined) booking.adminNote = adminNote;
  if (assignedPartner !== undefined) booking.assignedPartner = assignedPartner || null;
  await booking.save();

  // Tell the customer about every real status change. A mail failure never fails the update itself.
  let email = null;
  let driverEmail = null;
  if (statusChanged || (driverChanged && booking.status === 'assigned')) {
    try {
      await booking.populate('assignedPartner', 'name phone vehicleNumber');
      email = await sendStatusUpdate(booking);
    } catch (err) {
      console.error('Status email failed:', err.message);
      email = { emailSent: false, skipped: 'send_failed' };
    }
  }
  // The driver gets the trip details by email whenever driver details are saved on an assigned booking.
  if (driverChanged && booking.status === 'assigned') {
    try {
      driverEmail = await sendDriverAssignment(booking);
    } catch (err) {
      console.error('Driver email failed:', err.message);
      driverEmail = { emailSent: false, skipped: 'send_failed' };
    }
  }
  res.json({ success: true, data: booking, email, driverEmail, message: 'Booking updated' });
});

export const getWebsiteStats = handle(async (req, res) => {
  const [total, confirmed, completed, cancelled, paid, revenue, cities, routes, fareRules] = await Promise.all([
    WebBooking.countDocuments(),
    WebBooking.countDocuments({ status: 'confirmed' }),
    WebBooking.countDocuments({ status: 'completed' }),
    WebBooking.countDocuments({ status: 'cancelled' }),
    WebBooking.countDocuments({ 'payment.status': 'paid' }),
    WebBooking.aggregate([{ $match: { 'payment.status': 'paid' } }, { $group: { _id: null, sum: { $sum: '$payment.paidAmount' } } }]),
    WebCity.countDocuments(),
    WebRoute.countDocuments(),
    WebFareRule.countDocuments(),
  ]);
  res.json({
    success: true,
    data: { total, confirmed, completed, cancelled, paid, onlineRevenue: revenue[0]?.sum || 0, cities, routes, fareRules },
  });
});

// ───────── Seed defaults (safe: only inserts what is missing) ─────────
const DEFAULT_CITIES = [
  ['Delhi', 'Delhi', true], ['New Delhi', 'Delhi', true], ['Noida', 'Uttar Pradesh', false], ['Gurgaon', 'Haryana', true],
  ['Agra', 'Uttar Pradesh', true], ['Jaipur', 'Rajasthan', true], ['Chandigarh', 'Chandigarh', true],
  ['Dehradun', 'Uttarakhand', true], ['Haridwar', 'Uttarakhand', false], ['Rishikesh', 'Uttarakhand', false],
  ['Mathura', 'Uttar Pradesh', false], ['Lucknow', 'Uttar Pradesh', true], ['Varanasi', 'Uttar Pradesh', false],
  ['Mumbai', 'Maharashtra', true], ['Pune', 'Maharashtra', true], ['Ahmedabad', 'Gujarat', false],
  ['Shimla', 'Himachal Pradesh', false], ['Manali', 'Himachal Pradesh', false], ['Amritsar', 'Punjab', false],
  ['Udaipur', 'Rajasthan', false],
];

const DEFAULT_RULES = [
  { vehicleType: 'hatchback', name: 'Hatchback', model: 'WagonR, Swift or similar', seats: 4, perKmOneway: 11, perKmRound: 10, minKmOneway: 250, minKmPerDay: 250, driverAllowance: 300, driverAllowancePerDay: 300, sortOrder: 1,
    packages: [{ label: '4 Hrs / 40 Km', hours: 4, km: 40, price: 1100, extraKmRate: 12, extraHourRate: 150 }, { label: '8 Hrs / 80 Km', hours: 8, km: 80, price: 1900, extraKmRate: 12, extraHourRate: 150 }] },
  { vehicleType: 'sedan', name: 'Sedan', model: 'Dzire, Etios or similar', seats: 4, perKmOneway: 13, perKmRound: 12, minKmOneway: 250, minKmPerDay: 250, driverAllowance: 300, driverAllowancePerDay: 300, sortOrder: 2,
    packages: [{ label: '4 Hrs / 40 Km', hours: 4, km: 40, price: 1300, extraKmRate: 14, extraHourRate: 180 }, { label: '8 Hrs / 80 Km', hours: 8, km: 80, price: 2200, extraKmRate: 14, extraHourRate: 180 }] },
  { vehicleType: 'suv', name: 'SUV', model: 'Ertiga, Marazzo or similar', seats: 6, perKmOneway: 17, perKmRound: 16, minKmOneway: 250, minKmPerDay: 250, driverAllowance: 400, driverAllowancePerDay: 400, sortOrder: 3,
    packages: [{ label: '4 Hrs / 40 Km', hours: 4, km: 40, price: 1800, extraKmRate: 18, extraHourRate: 220 }, { label: '8 Hrs / 80 Km', hours: 8, km: 80, price: 3000, extraKmRate: 18, extraHourRate: 220 }] },
  { vehicleType: 'innova', name: 'Innova Crysta', model: 'Innova Crysta or similar', seats: 7, perKmOneway: 22, perKmRound: 20, minKmOneway: 250, minKmPerDay: 250, driverAllowance: 500, driverAllowancePerDay: 500, sortOrder: 4,
    packages: [{ label: '4 Hrs / 40 Km', hours: 4, km: 40, price: 2400, extraKmRate: 22, extraHourRate: 300 }, { label: '8 Hrs / 80 Km', hours: 8, km: 80, price: 3800, extraKmRate: 22, extraHourRate: 300 }] },
];

export const seedWebsiteDefaults = handle(async (req, res) => {
  if (!isSuper(req)) return forbid(res);
  let cities = 0;
  let rules = 0;
  for (const [name, state, isPopular] of DEFAULT_CITIES) {
    const exists = await WebCity.findOne({ name }).collation({ locale: 'en', strength: 2 });
    if (!exists) { await WebCity.create({ name, state, isPopular }); cities++; }
  }
  for (const rule of DEFAULT_RULES) {
    if (!(await WebFareRule.findOne({ vehicleType: rule.vehicleType }))) { await WebFareRule.create(rule); rules++; }
  }
  const zones = await seedDefaultZones();
  res.json({ success: true, message: `Added ${cities} cities, ${rules} fare rules and ${zones} fare zones`, data: { cities, rules, zones } });
});
