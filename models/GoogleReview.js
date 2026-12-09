import mongoose from 'mongoose';

// Real Google reviews of the business, collected from the Google Places API.
// Places returns at most 5 reviews per request, so every refresh merges what it gets here
// (from a few languages, which makes Google return different reviews).
const googleReviewSchema = new mongoose.Schema(
  {
    reviewId: { type: String, required: true, unique: true }, // Places review resource name
    rating: { type: Number, required: true, min: 1, max: 5 },
    text: { type: String, default: '' }, // original text, as the reviewer wrote it
    authorName: { type: String, default: 'Google user' },
    authorUrl: { type: String, default: '' },
    photoUrl: { type: String, default: '' },
    reviewUrl: { type: String, default: '' },
    publishTime: { type: Date, default: null },
    lastSeenAt: { type: Date, default: Date.now }, // last time Google returned it
  },
  { timestamps: true }
);

googleReviewSchema.index({ publishTime: -1 });
// Google Maps Platform terms allow caching Places content for at most 30 days:
// a review Google has not returned again within 30 days is removed automatically.
googleReviewSchema.index({ lastSeenAt: 1 }, { expireAfterSeconds: 30 * 24 * 60 * 60 });

export default mongoose.model('GoogleReview', googleReviewSchema);
