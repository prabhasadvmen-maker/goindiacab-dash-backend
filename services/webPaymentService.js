import WebBooking from '../models/WebBooking.js';
import WebCoupon from '../models/WebCoupon.js';
import { sendBookingConfirmation } from './webNotifyService.js';

// Amount (whole rupees) the customer pays online for this booking: the part payment, or the full fare when
// a pay-to-driver booking is paid online later.
export const expectedOnlineAmount = (booking) =>
  booking.fare.paymentOption === 'cash' ? booking.fare.total : booking.fare.paidNow;

// True when `orderId` is the booking's current Razorpay order or any earlier one (each retry creates a new order).
export const bookingOwnsOrder = (booking, orderId) =>
  !!orderId && (booking.payment.orderId === orderId || (booking.payment.orderIds || []).includes(orderId));

/**
 * Marks a booking as paid. The ONE place that does it: the browser's /payment/verify call and Razorpay's
 * webhook both end up here, whichever arrives first wins and the other sees `alreadyPaid`.
 * The update is conditional on the booking not being paid yet, so the coupon count and the confirmation
 * email can never run twice, even when both calls arrive at the same moment.
 *
 * Returns { booking, alreadyPaid } (booking is the fresh document).
 */
export const markBookingPaid = async (booking, { orderId, paymentId, paidAt = new Date() }) => {
  const wasCash = booking.fare.paymentOption === 'cash';
  const set = {
    'payment.status': 'paid',
    'payment.orderId': orderId,
    'payment.paymentId': paymentId,
    'payment.paidAmount': expectedOnlineAmount(booking),
    'payment.paidAt': paidAt,
  };
  // A pay-to-driver booking that is paid online becomes a fully paid online booking.
  if (wasCash) {
    set['fare.paymentOption'] = 'full';
    set['fare.paidNow'] = booking.fare.total;
    set['fare.payLater'] = 0;
  }

  const res = await WebBooking.updateOne({ _id: booking._id, 'payment.status': { $ne: 'paid' } }, { $set: set });
  const fresh = await WebBooking.findById(booking._id);
  if (res.modifiedCount !== 1) return { booking: fresh || booking, alreadyPaid: true };

  // A pay-to-driver booking already counted its coupon when it was created.
  if (fresh.fare.couponCode && !wasCash) {
    WebCoupon.updateOne({ code: fresh.fare.couponCode }, { $inc: { usedCount: 1 } }).catch(() => {});
  }

  // Fire-and-forget confirmation; a failure must not affect the payment.
  sendBookingConfirmation(fresh)
    .then((r) => WebBooking.updateOne({ _id: fresh._id }, { $set: { notification: r } }))
    .catch((err) => console.error('markBookingPaid: confirmation failed:', err?.message || err));

  return { booking: fresh, alreadyPaid: false };
};
