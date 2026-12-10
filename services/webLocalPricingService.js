import WebLocalCityPricing from '../models/WebLocalCityPricing.js';
import WebCity from '../models/WebCity.js';
import Setting from '../models/Setting.js';
import { publicReadCache } from './webCache.js';

// ─── Local / Hourly city-wise pricing ───────────────────────────────────────────────────────────
// An extra % on hourly rentals (trip type "local") that start in a priced city, e.g. Udaipur +35%.
//   • Only trip type "local": airport, one-way and round trips never change.
//   • The city is found by its id: the pickup's city name is matched exactly (case-insensitive) to an
//     active Hourly Rentals city, and that city's id is looked up in the pricing list.
//   • Applied once, by the server, from the vehicle's stored rates (services/webFareService.js); stored
//     rates are never changed, so the % can never be applied twice.
//   • A master switch (Setting.webLocalCityPricingEnabled) and a per-city switch; 0% means no change.

/** The cities and % from the pricing brief; the admin panel adds the missing ones on request. */
export const DEFAULT_LOCAL_CITIES = [
  { name: 'Udaipur', percent: 35 },
  { name: 'Jodhpur', percent: 35 },
  { name: 'Jaisalmer', percent: 35 },
  { name: 'Amritsar', percent: 35 },
  { name: 'Lucknow', percent: 35 },
];

export const MAX_LOCAL_PERCENT = 200;

const norm = (s) => String(s || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase().replace(/\s+/g, ' ');

/** Enabled flag and active priced cities (with names), cached with the other public reads. */
export const getLocalCityPricing = () =>
  publicReadCache.wrap('local-city-pricing', async () => {
    const [setting, rules] = await Promise.all([
      Setting.findOne().select('webLocalCityPricingEnabled').lean(),
      WebLocalCityPricing.find({ isActive: true, percent: { $gt: 0 } }).lean(),
    ]);
    const cities = rules.length
      ? await WebCity.find({ _id: { $in: rules.map((r) => r.city) }, isActive: true, hourlyRental: true }).select('name').lean()
      : [];
    const nameOf = new Map(cities.map((c) => [String(c._id), c.name]));
    return {
      enabled: setting?.webLocalCityPricingEnabled !== false,
      cities: rules
        .filter((r) => nameOf.has(String(r.city)))
        .map((r) => ({ cityId: String(r.city), cityName: nameOf.get(String(r.city)), percent: Number(r.percent) || 0 })),
    };
  });

/**
 * The priced city a pickup is in, or null. The pickup text is split on commas and each part is compared,
 * exactly, with the priced cities' names ("Udaipur, Rajasthan" and "City Palace, Udaipur" both match
 * Udaipur; "Udaipur Road" does not).
 */
export const matchLocalCity = (pricing, from) => {
  if (!pricing?.enabled || !pricing.cities?.length) return null;
  const parts = String(from || '').split(',').map(norm).filter(Boolean);
  for (const part of parts) {
    const hit = pricing.cities.find((c) => norm(c.cityName) === part);
    if (hit) return hit;
  }
  return null;
};

/** Never throws: if pricing cannot be read, hourly rentals keep their normal price. */
export const findLocalCityForTrip = async ({ tripType, from }) => {
  if (tripType !== 'local') return null;
  try {
    return matchLocalCity(await getLocalCityPricing(), from);
  } catch (err) {
    console.error('findLocalCityForTrip:', err.message);
    return null;
  }
};
