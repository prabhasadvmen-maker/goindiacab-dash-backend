// Pure fare calculation for the public website. All amounts are whole rupees.
const round = (n) => Math.round(Number(n) || 0);
// Per-km rates keep one decimal: a 70% zone surcharge turns ₹11/km into ₹18.7/km.
const round1 = (n) => Math.round((Number(n) || 0) * 10) / 10;

export const TRIP_TYPES = ['oneway', 'roundtrip', 'local', 'airport'];
// from = pickup from the airport, to = drop to the airport
export const AIRPORT_DIRS = ['from', 'to'];

// surchargePercent: fare-zone surcharge (services/webZoneService.js). It raises every per-km rate of the trip
// (base km and the rate beyond the included km); driver allowance, airport fees and hourly packages are unchanged.
export const calculateWebFare = (rule, { distanceKm, tripType = 'oneway', packageLabel = '', days = 1, airportDir = '', surchargePercent = 0 }) => {
  const dist = Math.max(0, Number(distanceKm) || 0);
  const nDays = Math.max(1, Math.floor(Number(days) || 1));
  // Hourly rentals are fixed city packages: never surcharged.
  const pct = tripType === 'local' ? 0 : Math.min(500, Math.max(0, Number(surchargePercent) || 0));
  const m = 1 + pct / 100;
  let baseKmFare = 0; // km charge before the surcharge, to report how much the zone added

  let baseFare = 0;
  let extraKmFare = 0;
  let driverAllowance = 0;
  let includedKm = 0;
  let billableKm = 0;
  let perKmAfter = 0;
  let includedHours = 0; // hourly rentals only
  let perHourAfter = 0;

  if (tripType === 'local') {
    const pkg = rule.packages.find((p) => p.label === packageLabel) || rule.packages[0];
    if (!pkg) throw new Error('No local package configured for this vehicle');
    baseFare = pkg.price;
    includedKm = pkg.km;
    includedHours = Number(pkg.hours) || 0;
    perHourAfter = Number(pkg.extraHourRate) || 0;
    perKmAfter = pkg.extraKmRate;
    billableKm = Math.max(dist, pkg.km);
    extraKmFare = Math.max(0, dist - pkg.km) * pkg.extraKmRate;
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
    // Own airport rates when configured, otherwise the one-way rates (so old vehicles keep their price).
    const a = rule.airport || {};
    const own = Number(a.perKm) > 0;
    const perKm = own ? a.perKm : rule.perKmOneway;
    const fee = airportDir === 'from' ? Number(a.pickupFee) || 0 : airportDir === 'to' ? Number(a.dropFee) || 0 : 0;
    includedKm = Math.max(dist, own ? Number(a.minKm) || 0 : rule.minKmOneway);
    billableKm = includedKm;
    perKmAfter = perKm * m;
    baseKmFare = includedKm * perKm;
    baseFare = baseKmFare * m + fee; // the airport fee is part of the base fare (never surcharged)
    driverAllowance = own ? Number(a.driverAllowance) || 0 : rule.driverAllowance;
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
  };
};

// Split total into pay-now / pay-later for the chosen payment option.
export const splitPayment = (total, paymentOption, partPercent) => {
  if (paymentOption === 'full') return { paidNow: total, payLater: 0 };
  if (paymentOption === 'cash') return { paidNow: 0, payLater: total }; // nothing online: the driver collects the full fare
  const paidNow = Math.round((total * partPercent) / 100);
  return { paidNow, payLater: total - paidNow };
};
