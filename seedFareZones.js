// Adds the default Char Dham fare zones (Yamunotri, Gangotri, Kedarnath, Badrinath at +70%) if they do not exist.
// Safe to run more than once: existing zones, and any edits a SuperAdmin made to them, are left as they are.
// Usage: node seedFareZones.js   (uses MONGODB_URI from .env, like seedFareRules.js)
// The same defaults can be added from the admin panel: Website → Fleet → Fare Zones → "Add Char Dham zones".
import mongoose from 'mongoose';
import dotenv from 'dotenv';
import WebFareZone from './models/WebFareZone.js';
import { DEFAULT_ZONES } from './services/webZoneService.js';

dotenv.config();

const run = async () => {
  await mongoose.connect(process.env.MONGODB_URI);
  let added = 0;
  for (const z of DEFAULT_ZONES) {
    if (await WebFareZone.exists({ code: z.code })) { console.log(`= ${z.name} already exists, left unchanged`); continue; }
    await WebFareZone.create(z);
    added++;
    console.log(`+ ${z.name}: +${z.surchargePercent}% (${z.keywords.join(', ')})`);
  }
  console.log(`Done. ${added} zone(s) added.`);
  await mongoose.disconnect();
};

run().catch((err) => { console.error(err); process.exit(1); });
