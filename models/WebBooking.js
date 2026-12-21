import mongoose from 'mongoose';

// Guest bookings created from the public website (no user login).
const webBookingSchema = new mongoose.Schema(
  {
    bookingId: { type: String, required: true, unique: true, index: true }, // GIC-XXXXXXXXX
    status: {
      type: String,
      enum: ['confirmed', 'assigned', 'in_progress', 'completed', 'cancelled'],
      default: 'confirmed',
    },
    passenger: {
      name: { type: String, required: true },
      mobile: { type: String, required: true, index: true }, // last 10 digits: duplicate / coupon checks
      mobileIntl: { type: String, default: '' }, // full international number with the country code, e.g. +447385955200
      email: { type: String, default: '' },
      pickupAddress: { type: String, required: true },
      dropAddress: { type: String, default: '' },
      instructions: { type: String, default: '' },
    },
    trip: {
      from: { type: String, required: true },
      to: { type: String, default: '' },
      stop: { type: String, default: '' }, // optional intermediate stop
      date: { type: String, required: true }, // YYYY-MM-DD
      time: { type: String, required: true }, // HH:mm
      tripType: { type: String, enum: ['oneway', 'roundtrip', 'local', 'airport'], default: 'oneway' },
      airportDir: { type: String, enum: ['', 'from', 'to'], default: '' }, // airport trips: from = pickup at airport, to = drop at airport
      package: { type: String, default: '' },
      days: { type: Number, default: 1 },
      returnDate: { type: String, default: '' }, // YYYY-MM-DD, round trips only
      distanceKm: { type: Number, default: 0 },
    },
    vehicle: {
      id: { type: String, required: true },
      name: { type: String, default: '' },
      model: { type: String, default: '' },
      seats: { type: Number, default: 4 },
    },
    fare: {
      baseFare: { type: Number, default: 0 },
      // Km / hours covered by the base fare and the rate charged beyond them (shown to the customer in the confirmation email).
      includedKm: { type: Number, default: 0 },
      extraKmRate: { type: Number, default: 0 },
      includedHours: { type: Number, default: 0 },
      extraHourRate: { type: Number, default: 0 },
      extraKmFare: { type: Number, default: 0 },
      driverAllowance: { type: Number, default: 0 },
      gst: { type: Number, default: 0 },
      addons: { type: [mongoose.Schema.Types.Mixed], default: [] },
      discount: { type: Number, default: 0 },
      couponCode: { type: String, default: '', index: true },
      total: { type: Number, required: true },
      paymentOption: { type: String, enum: ['full', 'part', 'cash'], default: 'part' }, // cash = the whole fare is paid to the driver
      paidNow: { type: Number, default: 0 }, // amount payable now
      payLater: { type: Number, default: 0 },
      // Fare zone surcharge (e.g. Char Dham +70%), already included in baseFare and extraKmRate.
      surcharge: {
        type: new mongoose.Schema(
          {
            zoneCode: { type: String, default: '' },
            zoneName: { type: String, default: '' },
            percent: { type: Number, default: 0 },
            amount: { type: Number, default: 0 }, // ₹ added to the base fare by the zone (before GST)
            matchedPlace: { type: String, default: '' }, // the pickup / drop / stop that matched
          },
          { _id: false }
        ),
        default: undefined,
      },
      // Local / Hourly city-wise % (e.g. Udaipur +35%), already included in baseFare and the extra rates.
      citySurcharge: {
        type: new mongoose.Schema(
          {
            cityId: { type: String, default: '' },
            cityName: { type: String, default: '' },
            percent: { type: Number, default: 0 },
            amount: { type: Number, default: 0 }, // ₹ added to the package price (before GST)
          },
          { _id: false }
        ),
        default: undefined,
      },
    },
    // Airport trips: how the fare was worked out (kept even if the vehicle's rates change later).
    airportPricing: {
      type: new mongoose.Schema(
        {
          slab: { type: String, default: '' }, // minimum | minimum_plus_km | per_km | legacy
          minFare: { type: Number, default: 0 },
          minFareKm: { type: Number, default: 0 },
          slabMaxKm: { type: Number, default: 0 },
          perKm: { type: Number, default: 0 },
          fee: { type: Number, default: 0 },
        },
        { _id: false }
      ),
      default: undefined,
    },
    payment: {
      status: { type: String, enum: ['pending', 'paid', 'failed'], default: 'pending' },
      orderId: { type: String, default: '' }, // the latest Razorpay order
      orderIds: { type: [String], default: [], index: true }, // every order made for this booking (each retry creates one)
      paymentId: { type: String, default: '' },
      paidAmount: { type: Number, default: 0 },
      paidAt: { type: Date, default: null },
    },
    notification: {
      emailSent: { type: Boolean, default: false },
      smsSent: { type: Boolean, default: false },
    },
    // One entry per status change made by the admin, shown as the customer's tracking timeline.
    statusHistory: {
      type: [{ _id: false, status: { type: String }, at: { type: Date, default: Date.now } }],
      default: [],
    },
    assignedPartner: { type: mongoose.Schema.Types.ObjectId, ref: 'Partner', default: null },
    // Driver details typed in by the admin when the booking is marked "assigned". Shown to the customer and emailed to both sides.
    assignedDriver: {
      name: { type: String, default: '', trim: true },
      phone: { type: String, default: '', trim: true },
      email: { type: String, default: '', trim: true, lowercase: true },
      vehicleNumber: { type: String, default: '', trim: true, uppercase: true },
      vehicleModel: { type: String, default: '', trim: true },
      assignedAt: { type: Date, default: null },
    },
    adminNote: { type: String, default: '' },
    cancelReason: { type: String, default: '' },
  },
  { timestamps: true }
);

// Admin booking list / payment history: filter by status, newest first.
webBookingSchema.index({ createdAt: -1 });
webBookingSchema.index({ status: 1, createdAt: -1 });
webBookingSchema.index({ 'payment.status': 1, 'payment.paidAt': -1 });

export default mongoose.model('WebBooking', webBookingSchema);
