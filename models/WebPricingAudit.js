import mongoose from 'mongoose';

// Audit log of admin pricing changes (who changed what, when, before → after). Entries are never edited.
const webPricingAuditSchema = new mongoose.Schema(
  {
    area: { type: String, required: true, index: true }, // local_city_pricing | airport_pricing | fare_zones
    action: { type: String, required: true }, // create | update | delete | enable | disable | seed
    entityId: { type: String, default: '' },
    label: { type: String, default: '' }, // e.g. "Udaipur"
    before: { type: mongoose.Schema.Types.Mixed, default: null },
    after: { type: mongoose.Schema.Types.Mixed, default: null },
    by: {
      id: { type: String, default: '' },
      name: { type: String, default: '' },
      email: { type: String, default: '' },
      role: { type: String, default: '' },
    },
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

webPricingAuditSchema.index({ createdAt: -1 });

export default mongoose.model('WebPricingAudit', webPricingAuditSchema);
