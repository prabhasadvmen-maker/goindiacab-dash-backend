// Pure fare calculation for the public website. All amounts are whole rupees.
const round = (n) => Math.round(Number(n) || 0);
// Per-km rates keep one decimal: a 70% zone surcharge turns ₹11/km into ₹18.7/km.
const round1 = (n) => Math.round((Number(n) || 0) * 10) / 10;

export const TRIP_TYPES = ['oneway', 'roundtrip', 'local', 'airport'];
// from = pickup from the airport, to = drop to the airport
export const AIRPORT_DIRS = ['from', 'to'];

// ─── Airport minimum-fare pricing ─────────────────────────────────────────────────────────────────
// Set per vehicle in the admin panel (Fleet → Airport Pricing). With a minimum fare set:
//   distance ≤ minFareKm (10)          → the minimum fare (same for 2, 5 or 10 km)
//   minFareKm < distance ≤ slabMaxKm   → minimum fare + (distance − minFareKm) × per-km rate
//   distance > slabMaxKm (250)         → distance × per-km rate (no minimum fare)
// The per-km rate is the vehicle's one-way (basic) rate, unless the admin set an airport-only rate.
// slabMaxKm = 0 keeps the minimum-fare formula at every distance. Without a minimum fare the vehicle
// keeps the older airport pricing (per-km with a minimum billable km).
export const AIRPORT_DEFAULTS = { minFareKm: 10, slabMaxKm: 250 };
export const AIRPORT_SLABS = ['minimum', 'minimum_plus_km', 'per_km', 'legacy'];

/** The airport settings of a fare rule, with defaults filled in. */
export const airportSettings = (rule = {}) => {
  const a = rule.airport || {};
  const ownRate = Number(a.perKm) > 0;
  const minFareKm = Number(a.minFareKm) > 0 ? Number(a.minFareKm) : AIRPORT_DEFAULTS.minFareKm;
  const slabMaxKm = a.slabMaxKm === undefined || a.slabMaxKm === null || a.slabMaxKm === '' ? AIRPORT_DEFAULTS.slabMaxKm : Math.max(0, Number(a.slabMaxKm) || 0);
  return {
    minFare: Math.max(0, Number(a.minFare) || 0),
    minFareKm,
    slabMaxKm,
    perKm: ownRate ? Number(a.perKm) : Number(rule.perKmOneway) || 0,
    ownRate,
    driverAllowance: Number(a.driverAllowance) || 0,
    pickupFee: Number(a.pickupFee) || 0,
    dropFee: Number(a.dropFee) || 0,
    minKm: Number(a.minKm) || 0,
  };
};

/** Which airport pricing slab a distance falls in. */
export const airportSlab = (s, dist) => {
  if (!(s.minFare > 0)) return 'legacy';
  if (s.slabMaxKm > 0 && dist > s.slabMaxKm) return 'per_km';
  return dist <= s.minFareKm ? 'minimum' : 'minimum_plus_km';
};

// surchargePercent: fare-zone surcharge (services/webZoneService.js). It raises every per-km rate of the trip
// (base km and the rate beyond the included km); driver allowance, airport fees and hourly packages are unchanged.
// localPercent: Local / Hourly city-wise pricing (services/webLocalPricingService.js). Hourly rentals only: it raises
// the package price and the extra-km / extra-hour rates; every other trip type ignores it.
export const calculateWebFare = (rule, { distanceKm, tripType = 'oneway', packageLabel = '', days = 1, airportDir = '', surchargePercent = 0, localPercent = 0 }) => {
  const dist = Math.max(0, Number(distanceKm) || 0);
  const nDays = Math.max(1, Math.floor(Number(days) || 1));
  // Hourly rentals are fixed city packages: never surcharged.
  const pct = tripType === 'local' ? 0 : Math.min(500, Math.max(0, Number(surchargePercent) || 0));
  const m = 1 + pct / 100;
  const cityPct = tripType === 'local' ? Math.min(200, Math.max(0, Number(localPercent) || 0)) : 0;
  const cm = 1 + cityPct / 100;
  let cityAmount = 0;
  let baseKmFare = 0; // km charge before the surcharge, to report how much the zone added

  let baseFare = 0;
  let extraKmFare = 0;
  let driverAllowance = 0;
  let includedKm = 0;
  let billableKm = 0;
  let perKmAfter = 0;
  let includedHours = 0; // hourly rentals only
  let perHourAfter = 0;
  let airport; // airport trips: how the fare was worked out (shown on the website and stored on the booking)

  if (tripType === 'local') {
    const pkg = rule.packages.find((p) => p.label === packageLabel) || rule.packages[0];
    if (!pkg) throw new Error('No local package configured for this vehicle');
    // City % on the package price and on the rates beyond the package (applied once, from the stored rates).
    baseFare = Math.round(Number(pkg.price) * cm);
    cityAmount = baseFare - Math.round(Number(pkg.price));
    includedKm = pkg.km;
    includedHours = Number(pkg.hours) || 0;
    perHourAfter = (Number(pkg.extraHourRate) || 0) * cm;
    perKmAfter = (Number(pkg.extraKmRate) || 0) * cm;
    billableKm = Math.max(dist, pkg.km);
    extraKmFare = Math.max(0, dist - pkg.km) * perKmAfter;
  } else if (tripType === 'roundtrip') {
    // Included km = the daily minimum (minKmPerDay x days) or the km the trip actually covers (there and back),
    // whichever is more. Delhi -> Agra -> Delhi in one day is 454 km, so 454 km is included, not 250.
    // The extra-km rate only applies to km driven beyond that, so no extra km fare exists at booking time.
    const travelKm = dist * 2;
    includedKm = Math.max(travelKm, rule.minKmPerDay * nDays);
    billableKm = includedKm;
    perKmAfter = (Number(rule.perKmRoundExtra) > 0 ? rule.perKmRoundExtra : rule.perKmRound) * m;
    baseKmFare = includedKm * rule.perKmRound;
    baseFare = baseKmFare * m;
    driverAllowance = rule.driverAllowancePerDay * nDays;
  } else if (tripType === 'airport') {
    const s = airportSettings(rule);
    const fee = airportDir === 'from' ? s.pickupFee : airportDir === 'to' ? s.dropFee : 0;
    const slab = airportSlab(s, dist);
    // The airport fee is part of the base fare; it and the minimum fare are never surcharged (zones raise km rates).
    if (slab === 'minimum') {
      includedKm = s.minFareKm;
      baseFare = s.minFare + fee;
    } else if (slab === 'minimum_plus_km') {
      includedKm = dist;
      baseKmFare = (dist - s.minFareKm) * s.perKm;
      baseFare = s.minFare + baseKmFare * m + fee;
    } else if (slab === 'per_km') {
      includedKm = dist;
      baseKmFare = dist * s.perKm;
      baseFare = baseKmFare * m + fee;
    } else {
      // No minimum fare set for this vehicle: older pricing (own airport rate with its minimum km, else the one-way rules).
      includedKm = Math.max(dist, s.ownRate ? s.minKm : Number(rule.minKmOneway) || 0);
      baseKmFare = includedKm * s.perKm;
      baseFare = baseKmFare * m + fee;
    }
    billableKm = includedKm;
    perKmAfter = s.perKm * m;
    // Minimum-fare pricing: only the airport driver allowance (usually 0). Older pricing: as before.
    driverAllowance = slab !== 'legacy' || s.ownRate ? s.driverAllowance : Number(rule.driverAllowance) || 0;
    airport = {
      slab,
      minFare: s.minFare,
      minFareKm: s.minFareKm,
      slabMaxKm: s.slabMaxKm,
      perKm: round1(s.perKm * m),
      fee,
    };
  } else {
    includedKm = Math.max(dist, rule.minKmOneway);
    billableKm = includedKm;
    perKmAfter = rule.perKmOneway * m;
    baseKmFare = includedKm * rule.perKmOneway;
    baseFare = baseKmFare * m;
    driverAllowance = rule.driverAllowance;
  }

  // The zone's share of the base fare (already included in baseFare; reported for admins and receipts).
  const surchargeAmount = pct > 0 ? round(baseFare) - round(baseFare - baseKmFare * (m - 1)) : 0;
  baseFare = round(baseFare);
  extraKmFare = round(extraKmFare);
  driverAllowance = round(driverAllowance);
  const gst = round(((baseFare + extraKmFare + driverAllowance) * rule.gstPercent) / 100);
  const total = baseFare + extraKmFare + driverAllowance + gst;

  return {
    baseFare,
    extraKmFare,
    driverAllowance,
    gst,
    total,
    billableKm: round(billableKm),
    includedKm: round(includedKm),
    perKmAfter: round1(perKmAfter),
    includedHours: round(includedHours),
    perHourAfter: round(perHourAfter),
    surcharge: { percent: pct, amount: surchargeAmount },
    citySurcharge: { percent: cityPct, amount: cityAmount },
    ...(airport ? { airport } : {}),
  };
};

// Split total into pay-now / pay-later for the chosen payment option.
export const splitPayment = (total, paymentOption, partPercent) => {
  if (paymentOption === 'full') return { paidNow: total, payLater: 0 };
  if (paymentOption === 'cash') return { paidNow: 0, payLater: total }; // nothing online: the driver collects the full fare
  const paidNow = Math.round((total * partPercent) / 100);
  return { paidNow, payLater: total - paidNow };
};
