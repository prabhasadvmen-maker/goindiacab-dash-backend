import mongoose from 'mongoose';

// Fare zones: places where the per-km rate is higher (e.g. the Char Dham hill routes).
// A trip is in a zone when its pickup, drop or stop matches one of the zone's keywords.
// The surcharge raises the km charge only; driver allowance, airport fees, add-ons and tolls are unchanged,
// and GST is worked out on the new total. Matching and pricing live in services/webZoneService.js.
const webFareZoneSchema = new mongoose.Schema(
  {
    code: { type: String, required: true, unique: true, lowercase: true, trim: true }, // "kedarnath"
    name: { type: String, required: true, trim: true }, // "Kedarnath Dham"
    group: { type: String, default: '', trim: true }, // "Char Dham": groups zones in the admin list and on the website
    keywords: {
      type: [String],
      default: [],
      validate: { validator: (v) => Array.isArray(v) && v.length > 0, message: 'Add at least one place keyword' },
    }, // "kedarnath", "gaurikund", "sonprayag" (whole words, case-insensitive)
    surchargePercent: { type: Number, required: true, min: 0, max: 500 }, // 70 = km rate x 1.7
    tripTypes: { type: [String], default: [] }, // empty = every trip type the zone supports (oneway | roundtrip | airport)
    vehicleTypes: { type: [String], default: [] }, // empty = every vehicle
    note: { type: String, default: '', trim: true }, // internal note for admins, never shown to customers
    sortOrder: { type: Number, default: 0 },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true }
);

export default mongoose.model('WebFareZone', webFareZoneSchema);
