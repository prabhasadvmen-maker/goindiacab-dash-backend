import crypto from 'crypto';
import WebBooking from '../models/WebBooking.js';
import { markBookingPaid, expectedOnlineAmount } from '../services/webPaymentService.js';

const HANDLED_EVENTS = ['payment.captured', 'order.paid'];

const validSignature = (rawBody, signature, secret) => {
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(String(signature || ''));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

// POST /api/payment/webhook - Razorpay tells us a payment succeeded, even when the customer's browser never
// reported it (tab closed, UPI app switch, network drop). Configure in Razorpay Dashboard > Webhooks with the
// events payment.captured and order.paid, and put the same secret in RAZORPAY_WEBHOOK_SECRET.
// Always answers 200 for events we cannot use (Razorpay would retry them for days); 5xx only for real errors.
export const razorpayWebhook = async (req, res) => {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
  if (!secret) {
    console.error('razorpayWebhook: RAZORPAY_WEBHOOK_SECRET is not set');
    return res.status(503).json({ success: false, error: 'WEBHOOK_NOT_CONFIGURED' });
  }
  const signature = req.headers['x-razorpay-signature'];
  if (!req.rawBody || !signature || !validSignature(req.rawBody, signature, secret)) {
    return res.status(400).json({ success: false, error: 'INVALID_SIGNATURE' });
  }

  try {
    const event = req.body || {};
    if (!HANDLED_EVENTS.includes(event.event)) return res.json({ success: true, ignored: event.event || 'unknown' });

    const payment = event.payload?.payment?.entity;
    const orderId = payment?.order_id || event.payload?.order?.entity?.id;
    const paymentId = payment?.id;
    if (!orderId || !paymentId) return res.json({ success: true, ignored: 'no-order-or-payment' });
    if (payment.status && payment.status !== 'captured') return res.json({ success: true, ignored: `payment-${payment.status}` });

    const booking = await WebBooking.findOne({ $or: [{ 'payment.orderId': orderId }, { 'payment.orderIds': orderId }] });
    if (!booking) {
      // /paynow (direct) orders have no booking; nothing to update.
      console.log(`razorpayWebhook: no booking for order ${orderId} (payment ${paymentId})`);
      return res.json({ success: true, ignored: 'no-booking' });
    }

    // The order was created by the server for exactly this amount; a different amount means something is off.
    const expectedPaise = Math.round(expectedOnlineAmount(booking) * 100);
    if (Number(payment.amount) !== expectedPaise) {
      console.error(`razorpayWebhook: amount mismatch for ${booking.bookingId}: paid ${payment.amount} paise, expected ${expectedPaise}`);
      return res.json({ success: true, ignored: 'amount-mismatch' });
    }

    const paidAt = payment.created_at ? new Date(payment.created_at * 1000) : new Date();
    const { alreadyPaid } = await markBookingPaid(booking, { orderId, paymentId, paidAt });
    if (!alreadyPaid) console.log(`razorpayWebhook: ${booking.bookingId} marked paid (${paymentId})`);
    return res.json({ success: true, bookingId: booking.bookingId, alreadyPaid });
  } catch (err) {
    console.error('razorpayWebhook:', err);
    return res.status(500).json({ success: false, error: 'SERVER_ERROR' });
  }
};
