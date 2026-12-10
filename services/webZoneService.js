import WebFareZone from '../models/WebFareZone.js';
import { publicReadCache } from './webCache.js';

// ─── Fare zones (destination surcharges) ─────────────────────────────────────────────────────────
// A zone raises the per-km rate for trips whose pickup, drop or stop is inside it (e.g. +70% on the
// Char Dham hill routes). Rules:
//  • Matching is by whole-word keywords on the place names the customer searched ("Kedarnath, Uttarakhand").
//  • If a trip touches several zones, the highest surcharge applies once; surcharges never stack.
//  • Hourly rentals (local) are never surcharged: their price is a fixed city package.

// Trip types a zone can apply to. Hourly rentals are fixed city packages, so they are left out.
export const ZONE_TRIP_TYPES = ['oneway', 'roundtrip', 'airport'];

// Defaults for the four Char Dham shrines. Keywords are the shrine and the last motorable point(s),
// so a drop at the base of the trek (Gaurikund, Janki Chatti) is priced the same as the shrine.
export const DEFAULT_ZONES = [
  { code: 'yamunotri', name: 'Yamunotri Dham', group: 'Char Dham', keywords: ['yamunotri', 'janki chatti', 'jankichatti', 'kharsali', 'hanuman chatti'], surchargePercent: 70, sortOrder: 1 },
  { code: 'gangotri', name: 'Gangotri Dham', group: 'Char Dham', keywords: ['gangotri', 'harsil', 'dharali'], surchargePercent: 70, sortOrder: 2 },
  { code: 'kedarnath', name: 'Kedarnath Dham', group: 'Char Dham', keywords: ['kedarnath', 'gaurikund', 'sonprayag'], surchargePercent: 70, sortOrder: 3 },
  { code: 'badrinath', name: 'Badrinath Dham', group: 'Char Dham', keywords: ['badrinath', 'mana village'], surchargePercent: 70, sortOrder: 4 },
];

/** "Gaurikund, Uttarakhand 246471" -> " gaurikund uttarakhand 246471 " (accents removed, punctuation to spaces). */
export const normalizePlace = (s) =>
  ` ${String(s || '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()} `;

/** Cleans an admin's keyword list: trimmed, lower case, unique, no empties. */
export const cleanKeywords = (list) =>
  [...new Set((Array.isArray(list) ? list : String(list || '').split(','))
    .map((k) => normalizePlace(k).trim())
    .filter((k) => k.length >= 2))].slice(0, 50);

/** True when `place` contains `keyword` as whole words ("sonprayag" matches "Sonprayag, Uttarakhand", not "Sonprayagpur"). */
export const placeHasKeyword = (place, keyword) => {
  const k = normalizePlace(keyword).trim();
  return k.length > 0 && normalizePlace(place).includes(` ${k} `);
};

const appliesTo = (zone, tripType, vehicleType) =>
  ZONE_TRIP_TYPES.includes(tripType) &&
  (!zone.tripTypes?.length || zone.tripTypes.includes(tripType)) &&
  (!zone.vehicleTypes?.length || !vehicleType || zone.vehicleTypes.includes(String(vehicleType).toLowerCase()));

/**
 * The zone that prices this trip, or null. Pure: takes the zone list, so it is easy to test.
 * Returns { zone, percent, matchedPlace, matchedKeyword } for the highest surcharge among matching zones.
 */
export const matchZone = (zones, { from = '', to = '', stop = '', tripType = 'oneway', vehicleType = '' } = {}) => {
  const places = [from, to, stop].map((p) => String(p || '').trim()).filter(Boolean);
  if (places.length === 0) return null;
  let best = null;
  for (const zone of zones || []) {
    if (zone.isActive === false || !(Number(zone.surchargePercent) > 0)) continue;
    if (!appliesTo(zone, tripType, vehicleType)) continue;
    for (const place of places) {
      const keyword = (zone.keywords || []).find((k) => placeHasKeyword(place, k));
      if (!keyword) continue;
      if (!best || Number(zone.surchargePercent) > best.percent) {
        best = { zone, percent: Number(zone.surchargePercent), matchedPlace: place, matchedKeyword: keyword };
      }
      break;
    }
  }
  return best;
};

/** Active zones, cached with the other public reads (admin edits clear the cache). */
export const getActiveZones = () =>
  publicReadCache.wrap('fare-zones', () => WebFareZone.find({ isActive: true }).sort({ sortOrder: 1, createdAt: 1 }).lean());

/** Zone for a trip, from the database. Never throws: pricing falls back to normal rates if zones cannot be read. */
export const findZoneForTrip = async (trip) => {
  try {
    return matchZone(await getActiveZones(), trip);
  } catch (err) {
    console.error('findZoneForTrip:', err.message);
    return null;
  }
};

/** What the website needs to show zone prices on its pages (no internal notes). */
export const publicZone = (z) => ({
  code: z.code,
  name: z.name,
  group: z.group || '',
  keywords: z.keywords || [],
  surchargePercent: Number(z.surchargePercent) || 0,
  tripTypes: z.tripTypes?.length ? z.tripTypes : ZONE_TRIP_TYPES,
  vehicleTypes: z.vehicleTypes || [],
});
