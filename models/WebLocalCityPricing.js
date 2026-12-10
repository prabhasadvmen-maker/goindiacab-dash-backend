import mongoose from 'mongoose';

// Local / Hourly city-wise pricing: an extra % on hourly rentals that start in a city (e.g. Udaipur +35%).
// Matched by the city's id (WebCity), so renaming a city keeps its pricing. Managed in the admin panel.
const webLocalCityPricingSchema = new mongoose.Schema(
  {
    city: { type: mongoose.Schema.Types.ObjectId, ref: 'WebCity', required: true, unique: true },
    percent: { type: Number, required: true, min: 0, max: 200 },
    isActive: { type: Boolean, default: true },
    note: { type: String, default: '', trim: true, maxlength: 200 },
    updatedBy: { type: String, default: '' }, // admin name / email of the last change
  },
  { timestamps: true }
);

export default mongoose.model('WebLocalCityPricing', webLocalCityPricingSchema);
