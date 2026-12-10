import express from 'express';
import { protect } from '../middleware/authMiddleware.js';
import { listCoupons, createCoupon, updateCoupon, deleteCoupon } from '../controllers/adminCouponController.js';
import {
  listCities, createCity, updateCity, deleteCity,
  listRoutes, createRoute, updateRoute, deleteRoute,
  listFareRules, createFareRule, updateFareRule, deleteFareRule, getAirportPricing, saveAirportPricing, previewAirportPricing,
  getLocalCityPricingAdmin, setLocalCityPricingEnabled, createLocalCityPricing, updateLocalCityPricing, deleteLocalCityPricing, seedLocalCityPricing, listPricingAudit,
  listAddons, createAddon, updateAddon, deleteAddon,
  listFareZones, createFareZone, updateFareZone, deleteFareZone, seedFareZones, previewFareZone,
  getPolicies, savePolicies, getWebMeta, getPaymentSettings, savePaymentSettings,
  listWebBookings, getWebBooking, updateWebBookingStatus,
  getWebsiteStats, seedWebsiteDefaults,
} from '../controllers/adminWebsiteController.js';

const router = express.Router();
router.use(protect);

// Mounted at /api/admins/website. Reads: Admin + SuperAdmin. Writes to cities/routes/fare rules: SuperAdmin only.
router.get('/stats', getWebsiteStats);
router.post('/seed-defaults', seedWebsiteDefaults);

router.route('/cities').get(listCities).post(createCity);
router.route('/cities/:id').put(updateCity).delete(deleteCity);

router.route('/routes').get(listRoutes).post(createRoute);
router.route('/routes/:id').put(updateRoute).delete(deleteRoute);

router.route('/fare-rules').get(listFareRules).post(createFareRule);
router.route('/fare-rules/airport-pricing').get(getAirportPricing).put(saveAirportPricing);
router.post('/fare-rules/airport-pricing/preview', previewAirportPricing);
router.route('/fare-rules/:id').put(updateFareRule).delete(deleteFareRule);

router.get('/meta', getWebMeta);
router.route('/policies').get(getPolicies).put(savePolicies);
router.route('/payment-settings').get(getPaymentSettings).put(savePaymentSettings);

// Fare zones: destination surcharges (Char Dham +70% etc.). Reads: Admin + SuperAdmin; writes: SuperAdmin.
router.route('/local-city-pricing').get(getLocalCityPricingAdmin).post(createLocalCityPricing);
router.put('/local-city-pricing/settings', setLocalCityPricingEnabled);
router.post('/local-city-pricing/seed-defaults', seedLocalCityPricing);
router.route('/local-city-pricing/:id').put(updateLocalCityPricing).delete(deleteLocalCityPricing);
router.get('/pricing-audit', listPricingAudit);
router.route('/fare-zones').get(listFareZones).post(createFareZone);
router.post('/fare-zones/seed-defaults', seedFareZones);
router.post('/fare-zones/preview', previewFareZone);
router.route('/fare-zones/:id').put(updateFareZone).delete(deleteFareZone);

router.route('/addons').get(listAddons).post(createAddon);
router.route('/addons/:id').put(updateAddon).delete(deleteAddon);

router.route('/coupons').get(listCoupons).post(createCoupon);
router.route('/coupons/:id').put(updateCoupon).delete(deleteCoupon);

router.get('/bookings', listWebBookings);
router.get('/bookings/:bookingId', getWebBooking);
router.patch('/bookings/:bookingId', updateWebBookingStatus);

export default router;
