import axios from './httpClient.js';
import WebFareRule from '../models/WebFareRule.js';
import { calculateWebFare } from './webFareService.js';
import { displayPhone, dialPhone } from './webPhone.js';

// Transactional email via Brevo when EMAIL_ENABLED=true and BREVO_API_KEY + BREVO_FROM_EMAIL are set.
// SMS has no provider wired for transactional messages yet (APITxT is OTP-only), so smsSent is always false.
//
// Optional env: APP_NAME, WEBSITE_URL (adds a "View booking" button), SUPPORT_EMAIL, SUPPORT_PHONE.

const NAVY = '#0B2A5B';
const ORANGE = '#FF6600';
const INK = '#1F2937';
const MUTED = '#6B7280';
const LINE = '#E5E7EB';
const SOFT = '#F8FAFC';

const brand = () => process.env.APP_NAME || 'GoIndiaCab';
const emailReady = () =>
  String(process.env.EMAIL_ENABLED).toLowerCase() === 'true' &&
  !!process.env.BREVO_API_KEY &&
  !!process.env.BREVO_FROM_EMAIL;

const esc = (v) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const inr = (n) => `₹${Number(n || 0).toLocaleString('en-IN')}`;

const IST = { timeZone: 'Asia/Kolkata' };
const fmtStamp = (d) =>
  d ? new Date(d).toLocaleString('en-IN', { ...IST, day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true }) : '';
const fmtPickup = (date, time) => {
  const d = new Date(`${date}T${time}:00+05:30`);
  if (Number.isNaN(d.getTime())) return `${date} ${time}`;
  return d.toLocaleString('en-IN', { ...IST, weekday: 'short', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: true });
};

const fmtDay = (d) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d || '');
  if (!m) return d || '';
  return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])).toLocaleDateString('en-IN', { timeZone: 'UTC', weekday: 'short', day: '2-digit', month: 'short', year: 'numeric' });
};

const TRIP_LABEL = { oneway: 'One-way Trip', roundtrip: 'Round Trip', local: 'Local Rental', airport: 'Airport Transfer' };

const STATUS_COPY = {
  confirmed: { label: 'Confirmed', color: '#2563EB', title: 'Your booking is confirmed', text: 'We have confirmed your booking. Driver details will be shared with you before pickup.' },
  assigned: { label: 'Driver Assigned', color: '#4F46E5', title: 'A driver has been assigned', text: 'A driver has been assigned to your trip. Please keep your phone reachable around pickup time.' },
  in_progress: { label: 'Trip In Progress', color: '#D97706', title: 'Your trip has started', text: 'Your trip is now in progress. Have a safe and comfortable journey!' },
  completed: { label: 'Trip Completed', color: '#16A34A', title: 'Your trip is completed', text: 'Thank you for travelling with us. We hope you had a great ride and look forward to serving you again.' },
  cancelled: { label: 'Cancelled', color: '#DC2626', title: 'Your booking has been cancelled', text: 'Your booking has been cancelled. If you did not request this or have any payment-related questions, please contact our support team.' },
};

// ───────── building blocks (table layout + inline styles: the only thing mail clients render reliably) ─────────

const kv = (label, value, { bold = false, color = INK } = {}) => `
  <tr>
    <td style="padding:7px 0;font-size:13px;color:${MUTED};vertical-align:top;">${label}</td>
    <td style="padding:7px 0;font-size:13px;color:${color};text-align:right;vertical-align:top;${bold ? 'font-weight:700;' : 'font-weight:600;'}">${value}</td>
  </tr>`;

const section = (title, rows) => `
  <tr><td style="padding:22px 28px 0;">
    <div style="font-size:11px;letter-spacing:1.2px;text-transform:uppercase;font-weight:700;color:${NAVY};padding-bottom:8px;border-bottom:2px solid ${ORANGE};">${title}</div>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:4px;">${rows}</table>
  </td></tr>`;

const route = (trip) => {
  const to = trip.to ? esc(trip.to) : 'Local';
  return `${esc(trip.from)}${trip.stop ? ` &rarr; ${esc(trip.stop)}` : ''} &rarr; ${to}`;
};

const tripRows = (booking) => {
  const { trip, vehicle } = booking;
  const rows = [
    kv('Trip type', esc(trip.tripType === 'airport' && trip.airportDir
      ? `Airport ${trip.airportDir === 'from' ? 'Pickup' : 'Drop'}`
      : TRIP_LABEL[trip.tripType] || trip.tripType)),
    kv('Pickup', esc(trip.from)),
  ];
  if (trip.stop) rows.push(kv('Stop', esc(trip.stop)));
  if (trip.to) rows.push(kv('Drop', esc(trip.to)));
  rows.push(kv('Pickup date &amp; time', esc(fmtPickup(trip.date, trip.time))));
  if (trip.tripType === 'local' && trip.package) rows.push(kv('Package', esc(trip.package)));
  if (trip.tripType === 'roundtrip' && trip.returnDate) rows.push(kv('Return date', esc(fmtDay(trip.returnDate))));
  if (trip.tripType === 'roundtrip' && trip.days > 1) rows.push(kv('Days', esc(trip.days)));
  if (trip.distanceKm > 0 && trip.tripType !== 'local') rows.push(kv('Distance', `${esc(trip.distanceKm)} km`));
  rows.push(kv('Cab', esc([vehicle.name, vehicle.model].filter(Boolean).join(' · '))));
  return rows.join('');
};

const passengerRows = (booking) => {
  const { passenger } = booking;
  const rows = [
    kv('Name', esc(passenger.name)),
    kv('Mobile', esc(displayPhone(passenger))),
    kv('Pickup address', esc(passenger.pickupAddress)),
  ];
  if (passenger.dropAddress) rows.push(kv('Drop address', esc(passenger.dropAddress)));
  if (passenger.instructions) rows.push(kv('Instructions', esc(passenger.instructions)));
  return rows.join('');
};

const bookingUrl = (booking) => {
  const base = siteBase();
  return base ? `${base}/booking/${encodeURIComponent(booking.bookingId)}` : '';
};

const button = (url, label) =>
  url
    ? `<tr><td align="center" style="padding:26px 28px 4px;">
        <a href="${esc(url)}" style="display:inline-block;background:${ORANGE};color:#ffffff;text-decoration:none;font-size:14px;font-weight:700;padding:12px 28px;border-radius:8px;">${label}</a>
      </td></tr>`
    : '';

const supportLine = () => {
  const email = process.env.SUPPORT_EMAIL || process.env.BREVO_FROM_EMAIL;
  const bits = [];
  if (process.env.SUPPORT_PHONE) bits.push(esc(process.env.SUPPORT_PHONE));
  if (email) bits.push(`<a href="mailto:${esc(email)}" style="color:${NAVY};text-decoration:none;">${esc(email)}</a>`);
  return bits.length ? `Need help? Contact us at ${bits.join(' &nbsp;|&nbsp; ')}` : '';
};

// Logo shown at the top of every email. Mail clients need a public https URL, so it is the one the website already serves.
// WEBSITE_URL may be written without a scheme ("goindiacab.com"); mail clients need a full https URL.
const siteBase = () => {
  // WEBSITE_URL is a comma-separated origin list (also used for CORS): take the first public one, never a localhost entry.
  const entries = String(process.env.WEBSITE_URL || '').split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean);
  const raw = entries.find((s) => !/localhost|127\.0\.0\.1/i.test(s)) || '';
  if (!raw) return '';
  return /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
};
// Always the website's own logo (public/goindiacab-logo-wide.png). The old EMAIL_LOGO_URL setting is no longer read:
// it pointed at a private R2 file / bare file name, which is what produced the blank logo box.
const logoUrl = () => (siteBase() ? `${siteBase()}/goindiacab-logo-wide.png` : '');

const logoCell = () => {
  const url = logoUrl();
  return url
    ? `<a href="${esc(siteBase() || url)}" style="text-decoration:none;"><img src="${esc(url)}" alt="${esc(brand())}" width="150" style="display:block;border:0;width:150px;max-width:150px;height:auto;background:#ffffff;border-radius:8px;padding:6px 8px;" /></a>`
    : `<span style="font-size:22px;font-weight:800;color:#ffffff;letter-spacing:.3px;">${esc(brand())}</span>`;
};

const layout = ({ preheader, badge, badgeColor, title, subtitle, body, footerNote }) => `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title></head>
<body style="margin:0;padding:0;background:#EEF2F7;font-family:'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:${INK};">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${esc(preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#EEF2F7;padding:24px 12px;">
<tr><td align="center">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;border-radius:14px;overflow:hidden;border:1px solid ${LINE};">
    <tr><td style="background:${NAVY};padding:22px 28px;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
        <td>${logoCell()}</td>
        <td align="right"><span style="display:inline-block;background:${badgeColor};color:#ffffff;font-size:11px;font-weight:700;letter-spacing:.8px;text-transform:uppercase;padding:5px 12px;border-radius:999px;">${esc(badge)}</span></td>
      </tr></table>
    </td></tr>
    <tr><td style="padding:28px 28px 0;">
      <div style="font-size:21px;font-weight:800;color:${INK};line-height:1.3;">${title}</div>
      <div style="font-size:14px;color:${MUTED};margin-top:8px;line-height:1.6;">${subtitle}</div>
    </td></tr>
    ${body}
    <tr><td style="padding:28px;">
      <div style="border-top:1px solid ${LINE};padding-top:18px;font-size:12px;color:${MUTED};line-height:1.7;text-align:center;">
        ${supportLine()}<br/>
        ${footerNote || `This is an automated email from ${esc(brand())}. Please keep your Booking ID handy for any queries.`}
      </div>
    </td></tr>
  </table>
</td></tr></table>
</body></html>`;

// ───────── receipt (sent once, after payment is verified) ─────────

const receiptHtml = (booking, limits) => {
  const { fare, payment, passenger } = booking;
  const cash = fare.paymentOption === 'cash'; // whole fare is paid to the driver, nothing was paid online
  const addons = (fare.addons || []).filter((a) => a && Number(a.price) > 0);
  const subtotal = Number(fare.total || 0) + Number(fare.discount || 0);

  const fareRows = [
    kv('Base fare', inr(fare.baseFare)),
    fare.extraKmFare > 0 ? kv('Extra km charges', inr(fare.extraKmFare)) : '',
    fare.driverAllowance > 0 ? kv('Driver allowance', inr(fare.driverAllowance)) : '',
    ...addons.map((a) => kv(esc(a.label || 'Add-on'), inr(a.price))),
    fare.gst > 0 ? kv('GST', inr(fare.gst)) : '',
    fare.discount > 0 ? kv('Subtotal', inr(subtotal)) : '',
    fare.discount > 0 ? kv(`Coupon discount${fare.couponCode ? ` (${esc(fare.couponCode)})` : ''}`, `- ${inr(fare.discount)}`, { color: '#16A34A', bold: true }) : '',
  ].join('');

  const limitSection = limitBlock(limits || { includedKm: Number(fare.includedKm) || 0, extraKmRate: Number(fare.extraKmRate) || 0, includedHours: Number(fare.includedHours) || 0, extraHourRate: Number(fare.extraHourRate) || 0 }, 'customer');

  const totals = `
    <tr><td style="padding:22px 28px 0;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${SOFT};border:1px solid ${LINE};border-radius:10px;">
        <tr><td style="padding:14px 18px;">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0">
            ${kv('Total fare', inr(fare.total), { bold: true })}
            ${cash ? '' : kv('Paid online', inr(payment.paidAmount || fare.paidNow), { bold: true, color: '#16A34A' })}
            ${fare.payLater > 0 ? kv(cash ? 'To pay to the driver' : 'Balance to pay to driver', inr(fare.payLater), { bold: true, color: ORANGE }) : kv('Balance due', inr(0), { bold: true })}
          </table>
        </td></tr>
      </table>
    </td></tr>`;

  const paymentRows = cash ? [
    kv('Status', '<span style="color:#D97706;">Pay to driver</span>'),
    kv('Method', 'Cash / UPI to the driver after the ride'),
    kv('Payment option', 'Pay to driver'),
  ].join('') : [
    kv('Status', '<span style="color:#16A34A;">Paid</span>'),
    payment.paidAt ? kv('Paid on', esc(fmtStamp(payment.paidAt))) : '',
    payment.paymentId ? kv('Payment ID', esc(payment.paymentId)) : '',
    kv('Method', 'Online (Razorpay)'),
    kv('Payment option', fare.paymentOption === 'full' ? 'Full payment' : 'Part payment'),
  ].join('');

  const body = `
    ${section('Booking details', kv('Booking ID', `<span style="font-family:Consolas,Menlo,monospace;color:${NAVY};">${esc(booking.bookingId)}</span>`, { bold: true }) + kv('Booked on', esc(fmtStamp(booking.createdAt))))}
    ${section('Trip details', tripRows(booking))}
    ${section('Passenger', passengerRows(booking))}
    ${section('Fare summary', fareRows)}
    ${totals}
    ${limitSection}
    ${section('Payment', paymentRows)}
    ${button(bookingUrl(booking), 'View Booking')}`;

  return layout({
    preheader: cash
      ? `Booking ${booking.bookingId} is confirmed. Please pay ${inr(fare.payLater)} to the driver.`
      : `Payment of ${inr(payment.paidAmount || fare.paidNow)} received. Booking ${booking.bookingId} is confirmed.`,
    badge: cash ? 'Booking confirmed' : 'Receipt',
    badgeColor: cash ? '#D97706' : '#16A34A',
    title: `Booking confirmed, ${esc(passenger.name)}!`,
    subtitle: cash
      ? `Your cab is booked. Please pay <b style="color:${INK};">${inr(fare.payLater)}</b> to the driver for <b style="color:${INK};">${route(booking.trip)}</b>.`
      : `We have received your payment and your cab is booked. Here is your receipt for <b style="color:${INK};">${route(booking.trip)}</b>.`,
    body,
  });
};

// ───────── status update (sent whenever the admin changes the booking status) ─────────

// Km / hour limits and the rates charged beyond them. New bookings store them; older ones are worked out again from the vehicle's fare rule.
const limitsOf = async (booking) => {
  const f = booking.fare || {};
  const stored = { includedKm: Number(f.includedKm) || 0, extraKmRate: Number(f.extraKmRate) || 0, includedHours: Number(f.includedHours) || 0, extraHourRate: Number(f.extraHourRate) || 0 };
  if (stored.extraKmRate > 0) return stored;
  try {
    const rule = await WebFareRule.findOne({ vehicleType: booking.vehicle?.id }).lean();
    if (!rule) return stored;
    const t = booking.trip || {};
    const calc = calculateWebFare(rule, { distanceKm: t.distanceKm, tripType: t.tripType, packageLabel: t.package, days: t.days, airportDir: t.airportDir, surchargePercent: f.surcharge?.percent || 0, localPercent: f.citySurcharge?.percent || 0 });
    return { includedKm: calc.includedKm, extraKmRate: calc.perKmAfter, includedHours: calc.includedHours, extraHourRate: calc.perHourAfter };
  } catch {
    return stored;
  }
};

// "Km limit & extra charges" block shared by the customer receipt and the driver mail.
const limitBlock = (limits, audience) => {
  const { includedKm, extraKmRate, includedHours, extraHourRate } = limits;
  if (!(extraKmRate > 0)) return '';
  const rows = [
    includedKm > 0 ? kv('Km limit (included in fare)', `${includedKm} km`, { bold: true }) : '',
    kv('Extra km charge', `<span style="color:${ORANGE};">${inr(extraKmRate)} per km</span>`, { bold: true }),
    includedHours > 0 && extraHourRate > 0 ? kv('Hours limit (included in fare)', `${includedHours} hrs`, { bold: true }) : '',
    includedHours > 0 && extraHourRate > 0 ? kv('Extra hour charge', `<span style="color:${ORANGE};">${inr(extraHourRate)} per hour</span>`, { bold: true }) : '',
  ].join('');
  const lim = includedKm > 0 ? `${includedKm} km` : 'the included km';
  const note = audience === 'driver'
    ? `If the trip runs beyond ${lim}, collect the extra distance from the passenger at ${inr(extraKmRate)} per km at the end of the trip, in addition to the amount above.`
    : `If the trip goes beyond ${lim}, the extra distance is charged at ${inr(extraKmRate)} per km and paid to the driver at the end of the trip.`;
  return `${section(audience === 'driver' ? 'Km limit &amp; extra charges' : 'Extra km &amp; limits', rows)}
    <tr><td style="padding:10px 28px 0;font-size:12px;line-height:1.5;color:#64748B;">${note}</td></tr>`;
};

// Driver typed in by the admin (assignedDriver) wins; a linked Partner record is the fallback.
const driverOf = (booking) => {
  const d = booking.assignedDriver;
  if (d && d.name) return { name: d.name, phone: d.phone, email: d.email, vehicleNumber: d.vehicleNumber, vehicleModel: d.vehicleModel };
  const p = booking.assignedPartner;
  if (p && typeof p === 'object' && p.name) return { name: p.name, phone: p.phone, email: '', vehicleNumber: p.vehicleNumber, vehicleModel: '' };
  return null;
};

const driverRows = (booking) => {
  const p = driverOf(booking);
  if (!p) return '';
  return section('Your driver', [
    kv('Name', esc(p.name)),
    p.phone ? kv('Mobile', `+91 ${esc(p.phone)}`) : '',
    p.vehicleNumber ? kv('Vehicle number', esc(p.vehicleNumber)) : '',
    p.vehicleModel ? kv('Vehicle', esc(p.vehicleModel)) : '',
  ].join(''));
};

// Mail for the driver: everything needed to do the pickup.
const driverTripHtml = (booking, limits) => {
  const d = driverOf(booking);
  const { fare, passenger } = booking;
  const due = Number(fare.payLater) || 0;
  const body = `
    ${section('Trip', [
      kv('Booking ID', `<span style="font-family:Consolas,Menlo,monospace;color:${NAVY};">${esc(booking.bookingId)}</span>`, { bold: true }),
      tripRows(booking),
    ].join(''))}
    ${section('Passenger', [
      kv('Name', esc(passenger.name)),
      kv('Mobile', esc(displayPhone(passenger))),
      kv('Pickup address', esc(passenger.pickupAddress)),
      passenger.dropAddress ? kv('Drop address', esc(passenger.dropAddress)) : '',
      passenger.instructions ? kv('Instructions', esc(passenger.instructions)) : '',
    ].join(''))}
    ${section('Payment', [
      kv('Total fare', inr(fare.total)),
      kv('Paid online', inr(booking.payment?.status === 'paid' ? booking.payment.paidAmount || fare.paidNow : 0)),
      kv('Collect from passenger', inr(due), { bold: true, color: ORANGE }),
    ].join(''))}
    ${limitBlock(limits, 'driver')}`;
  return {
    subject: `New trip assigned - ${booking.bookingId} - ${fmtPickup(booking.trip.date, booking.trip.time)}`,
    html: layout({
      preheader: `New trip ${booking.bookingId}: ${booking.trip.from}${booking.trip.to ? ` to ${booking.trip.to}` : ''}.`,
      badge: 'New Trip',
      badgeColor: '#4F46E5',
      title: 'A new trip is assigned to you',
      subtitle: `Hi ${esc(d?.name || 'Driver')}, please be at the pickup point on time and call the passenger before you start.`,
      body,
    }),
  };
};

const statusHtml = (booking) => {
  const copy = STATUS_COPY[booking.status] || { label: booking.status, color: NAVY, title: 'Booking update', text: `Your booking status is now ${booking.status}.` };
  const { fare, trip, vehicle } = booking;

  const summary = [
    kv('Booking ID', `<span style="font-family:Consolas,Menlo,monospace;color:${NAVY};">${esc(booking.bookingId)}</span>`, { bold: true }),
    kv('Status', `<span style="color:${copy.color};">${esc(copy.label)}</span>`, { bold: true }),
    kv('Route', route(trip)),
    kv('Pickup date &amp; time', esc(fmtPickup(trip.date, trip.time))),
    kv('Cab', esc([vehicle.name, vehicle.model].filter(Boolean).join(' · '))),
  ].join('');

  const amountRows = [
    kv('Total fare', inr(fare.total)),
    kv('Paid online', inr(booking.payment?.status === 'paid' ? booking.payment.paidAmount || fare.paidNow : 0)),
    booking.status !== 'cancelled' && fare.payLater > 0 ? kv('Balance to pay to driver', inr(fare.payLater), { bold: true, color: ORANGE }) : '',
  ].join('');

  const reason = booking.status === 'cancelled' && booking.cancelReason
    ? section('Reason', `<tr><td style="padding:8px 0;font-size:13px;color:${INK};line-height:1.6;">${esc(booking.cancelReason)}</td></tr>`)
    : '';

  const body = `
    ${section('Booking summary', summary)}
    ${booking.status === 'assigned' ? driverRows(booking) : ''}
    ${reason}
    ${section('Fare', amountRows)}
    ${button(bookingUrl(booking), 'View Booking')}`;

  return {
    subject: `${copy.title} - ${booking.bookingId}`,
    html: layout({
      preheader: `${copy.title}. Booking ${booking.bookingId}.`,
      badge: copy.label,
      badgeColor: copy.color,
      title: `${copy.title}`,
      subtitle: `Hi ${esc(booking.passenger.name)}, ${esc(copy.text)}`,
      body,
    }),
  };
};

// ───────── WhatsApp ─────────

const waReady = () =>
  !!process.env.WHATSAPP_ACCESS_TOKEN &&
  !!process.env.WHATSAPP_PHONE_NUMBER_ID;

const waPost = async (to, templateName, params) => {
  const raw = String(to).trim();
  const phone = raw.replace(/\D/g, '');
  // A number written with "+" already has its country code (e.g. "+447385955200"); anything else is an Indian number.
  const num = raw.startsWith('+') || phone.startsWith('91') ? phone : `91${phone}`;
  await axios.post(
    `https://graph.facebook.com/v26.0/${process.env.WHATSAPP_PHONE_NUMBER_ID}/messages`,
    {
      messaging_product: 'whatsapp',
      to: num,
      type: 'template',
      template: {
        name: templateName,
        language: { code: process.env.WHATSAPP_TEMPLATE_LANG || 'en' },
        components: [{ type: 'body', parameters: params.map((t) => ({ type: 'text', text: String(t) })) }],
      },
    },
    { headers: { Authorization: `Bearer ${process.env.WHATSAPP_ACCESS_TOKEN}`, 'Content-Type': 'application/json' }, timeout: 10000 }
  );
};

export const sendWhatsApp = async (mobile, booking) => {
  if (!waReady() || !process.env.WHATSAPP_TEMPLATE_NAME) return false;
  const { trip, vehicle, fare, bookingId, passenger } = booking;
  const cash = fare.paymentOption === 'cash';
  const tripType = TRIP_LABEL[trip.tripType] || trip.tripType;
  const paymentLine = cash ? `Pay Rs.${fare.payLater} to driver` : `Paid Rs.${fare.paidNow || fare.total} online`;
  const extraKmLine = fare.includedKm > 0 && fare.extraKmRate > 0
    ? `${paymentLine} | Incl. ${fare.includedKm}km, extra Rs.${fare.extraKmRate}/km`
    : paymentLine;
  // booking_confirmation template: {{1}}=name {{2}}=bookingId {{3}}=from {{4}}=to {{5}}=datetime {{6}}=cab {{7}}=payment
  try {
    await waPost(mobile, 'booking_confirmation', [
      passenger.name,
      bookingId,
      trip.from,
      trip.to || 'Local',
      fmtPickup(trip.date, trip.time),
      [vehicle.name, vehicle.model].filter(Boolean).join(' '),
      extraKmLine,
    ]);
    return true;
  } catch (err) {
    console.error('WhatsApp user send failed:', err.response?.data || err.message);
    return false;
  }
};

const sendOwnerWhatsApp = async (booking) => {
  if (!waReady() || !process.env.WHATSAPP_OWNER_PHONE) return false;
  const { trip, vehicle, fare, bookingId, passenger } = booking;
  const cash = fare.paymentOption === 'cash';
  const paymentLine = cash ? `Pay Rs.${fare.total} to Driver` : `Paid Rs.${fare.paidNow || fare.total} Online`;
  const extraKmLine = fare.includedKm > 0 && fare.extraKmRate > 0
    ? `${paymentLine} | Incl. ${fare.includedKm}km, extra Rs.${fare.extraKmRate}/km`
    : paymentLine;
  // booking_confirmation template: {{1}}=name {{2}}=bookingId {{3}}=from {{4}}=to {{5}}=datetime {{6}}=cab {{7}}=payment
  try {
    await waPost(process.env.WHATSAPP_OWNER_PHONE, 'booking_confirmation', [
      `${passenger.name} (${dialPhone(passenger)})`,
      bookingId,
      trip.from,
      trip.to || 'Local',
      fmtPickup(trip.date, trip.time),
      [vehicle.name, vehicle.model].filter(Boolean).join(' '),
      extraKmLine,
    ]);
    return true;
  } catch (err) {
    console.error('WhatsApp owner notify failed:', err.response?.data || err.message);
    return false;
  }
};

const sendDriverWhatsApp = async (booking) => {
  const d = driverOf(booking);
  if (!waReady() || !d?.phone) return false;
  const { trip, vehicle, fare, bookingId, passenger } = booking;
  const cash = fare.paymentOption === 'cash';
  const collect = cash ? `Rs.${fare.total}` : `Rs.${fare.payLater}`;
  const extraKm = fare.includedKm > 0 && fare.extraKmRate > 0
    ? `, Extra: Rs.${fare.extraKmRate}/km` : '';
  const distInfo = fare.includedKm > 0 ? `${fare.includedKm} km included${extraKm}` : '';
  try {
    await waPost(d.phone, 'booking_confirmation', [
      d.name,
      bookingId,
      trip.from,
      trip.to || 'Local',
      `${fmtPickup(trip.date, trip.time)}`,
      `${[vehicle.name, vehicle.model].filter(Boolean).join(' ')}${distInfo ? ` | ${distInfo}` : ''}`,
      `Collect ${collect} | Passenger: ${passenger.name}, ${passenger.mobileIntl || `+91${String(passenger.mobile).replace(/\D/g, '').replace(/^91/, '')}`} | Pickup: ${passenger.pickupAddress || trip.from}`,
    ]);
    return true;
  } catch (err) {
    console.error('WhatsApp driver send failed:', err.response?.data || err.message);
    return false;
  }
};

const sendUserDriverAssignedWhatsApp = async (booking) => {
  if (!waReady()) return false;
  const d = driverOf(booking);
  if (!d?.name) return false;
  const { trip, vehicle, fare, bookingId, passenger } = booking;
  const cash = fare.paymentOption === 'cash';
  const payLine = cash ? `Pay Rs.${fare.payLater} to driver` : `Paid Rs.${fare.paidNow || fare.total} online`;
  const extraKm = fare.includedKm > 0 && fare.extraKmRate > 0
    ? `, Extra: Rs.${fare.extraKmRate}/km` : '';
  const distInfo = fare.includedKm > 0 ? `${fare.includedKm} km included${extraKm}` : '';
  const driverPhone = d.phone ? `+91${String(d.phone).replace(/\D/g, '').replace(/^91/, '')}` : '';
  const vehicleInfo = [d.vehicleNumber, d.vehicleModel || [vehicle.name, vehicle.model].filter(Boolean).join(' ')].filter(Boolean).join(' | ');
  try {
    await waPost(dialPhone(passenger), 'booking_confirmation', [
      passenger.name,
      bookingId,
      trip.from,
      trip.to || 'Local',
      fmtPickup(trip.date, trip.time),
      `Driver: ${d.name}${driverPhone ? `, ${driverPhone}` : ''}${vehicleInfo ? ` | ${vehicleInfo}` : ''}`,
      `${payLine}${distInfo ? ` | ${distInfo}` : ''}`,
    ]);
    return true;
  } catch (err) {
    console.error('WhatsApp user driver-assigned send failed:', err.response?.data || err.message);
    return false;
  }
};

// ───────── sending ─────────

const sendMail = async ({ to, name, subject, html }) => {
  try {
    const supportEmail = process.env.SUPPORT_EMAIL;
    await axios.post(
      'https://api.brevo.com/v3/smtp/email',
      {
        sender: { name: process.env.BREVO_FROM_NAME || brand(), email: process.env.BREVO_FROM_EMAIL },
        to: [{ email: to, name }],
        ...(supportEmail ? { replyTo: { email: supportEmail } } : {}),
        subject,
        htmlContent: html,
      },
      { headers: { 'api-key': process.env.BREVO_API_KEY }, timeout: 10000 }
    );
    return true;
  } catch (err) {
    console.error('Booking email failed:', err.response?.data || err.message);
    return false;
  }
};

// Receipt after a verified payment. Return shape is stored on booking.notification.
export const sendBookingConfirmation = async (booking, { skipCustomerWhatsApp = false } = {}) => {
  const result = { emailSent: false, smsSent: false, whatsappSent: false };
  if (emailReady() && booking.passenger.email) {
    result.emailSent = await sendMail({
      to: booking.passenger.email,
      name: booking.passenger.name,
      subject: booking.fare.paymentOption === 'cash'
        ? `Booking confirmed - pay ${inr(booking.fare.payLater)} to the driver - ${booking.bookingId}`
        : `Booking confirmed & payment receipt - ${booking.bookingId}`,
      html: receiptHtml(booking, await limitsOf(booking)),
    });
  }
  if (booking.passenger.mobile && !skipCustomerWhatsApp) {
    result.whatsappSent = await sendWhatsApp(dialPhone(booking.passenger), booking);
  }
  sendOwnerWhatsApp(booking).catch(() => {});
  return result;
};

// Status-change mail. `booking.assignedPartner` should be populated for the driver block.
export const sendStatusUpdate = async (booking) => {
  if (!booking.passenger.email) return { emailSent: false, skipped: 'no_email' };
  if (!emailReady()) return { emailSent: false, skipped: 'email_disabled' };
  const { subject, html } = statusHtml(booking);
  const emailSent = await sendMail({ to: booking.passenger.email, name: booking.passenger.name, subject, html });
  return { emailSent, skipped: emailSent ? undefined : 'send_failed' };
};

// Trip details to the driver the admin entered (only when a driver email was given).
export const sendDriverAssignment = async (booking) => {
  const d = driverOf(booking);
  const result = { emailSent: false, whatsappSent: false, userWhatsappSent: false };
  if (emailReady() && d?.email) {
    const { subject, html } = driverTripHtml(booking, await limitsOf(booking));
    result.emailSent = await sendMail({ to: d.email, name: d.name, subject, html });
  }
  result.whatsappSent = await sendDriverWhatsApp(booking);
  result.userWhatsappSent = await sendUserDriverAssignedWhatsApp(booking);
  return result;
};

// New website contact inquiry -> notification mail to the office inbox.
export const sendContactInquiryNotification = async (inquiry) => {
  if (!emailReady()) return false;
  const to = process.env.CONTACT_NOTIFY_EMAIL || 'info@goindiacab.com';
  const body = `
    ${section('Inquiry details', [
      kv('Name', esc(inquiry.name), { bold: true }),
      kv('Phone', `<a href="tel:+91${esc(inquiry.phone)}" style="color:${NAVY};text-decoration:none;">+91 ${esc(inquiry.phone)}</a>`),
      kv('Email', inquiry.email ? `<a href="mailto:${esc(inquiry.email)}" style="color:${NAVY};text-decoration:none;">${esc(inquiry.email)}</a>` : '&mdash;'),
      kv('Subject', esc(inquiry.subject)),
      inquiry.serviceType ? kv('Service type', esc(inquiry.serviceType)) : '',
      inquiry.pickupLocation ? kv('Pickup', esc(inquiry.pickupLocation)) : '',
      inquiry.dropLocation ? kv('Drop', esc(inquiry.dropLocation)) : '',
      inquiry.travelDate ? kv('Travel date', esc(fmtDay(inquiry.travelDate))) : '',
      inquiry.passengers ? kv('Passengers', esc(inquiry.passengers)) : '',
      kv('Received', esc(fmtStamp(inquiry.createdAt || new Date()))),
    ].join(''))}
    ${section('Message', `<tr><td style="padding:10px 0;font-size:14px;color:${INK};line-height:1.7;white-space:pre-wrap;">${esc(inquiry.message)}</td></tr>`)}`;
  const html = layout({
    preheader: `${inquiry.name} (${inquiry.phone}): ${inquiry.subject}`,
    badge: 'New Inquiry',
    badgeColor: ORANGE,
    title: 'New contact inquiry received',
    subtitle: `${esc(inquiry.name)} submitted the contact form on the website. Manage it in the SuperAdmin dashboard under Contact Inquiries.`,
    body,
  });
  return sendMail({ to, name: `${brand()} Team`, subject: `New inquiry: ${inquiry.subject} - ${inquiry.name}`, html });
};

// Acknowledgement mail to the person who submitted the contact form (only when they gave an email).
export const sendContactConfirmation = async (inquiry) => {
  if (!emailReady() || !inquiry.email) return false;
  const trip = [
    inquiry.serviceType ? kv('Service', esc(inquiry.serviceType)) : '',
    inquiry.pickupLocation ? kv('Pickup', esc(inquiry.pickupLocation)) : '',
    inquiry.dropLocation ? kv('Drop', esc(inquiry.dropLocation)) : '',
    inquiry.travelDate ? kv('Travel date', esc(fmtDay(inquiry.travelDate))) : '',
    inquiry.passengers ? kv('Passengers', esc(inquiry.passengers)) : '',
  ].join('');
  const body = `
    ${section('Your inquiry', [
      kv('Subject', esc(inquiry.subject)),
      kv('Phone', `+91 ${esc(inquiry.phone)}`),
      kv('Submitted', esc(fmtStamp(inquiry.createdAt || new Date()))),
      trip,
    ].join(''))}
    ${section('Your message', `<tr><td style="padding:10px 0;font-size:14px;color:${INK};line-height:1.7;white-space:pre-wrap;">${esc(inquiry.message)}</td></tr>`)}
    ${button(siteBase(), 'Visit GoIndiaCab')}`;
  const html = layout({
    preheader: 'We have received your message and will get back to you shortly.',
    badge: 'Received',
    badgeColor: '#16A34A',
    title: `Thank you, ${esc(inquiry.name)}!`,
    subtitle: 'We have received your message. Our team will review it and get back to you shortly, usually within 24 hours. For anything urgent, please call us.',
    body,
    footerNote: `${supportLine()}<br/>This is an automated confirmation from ${esc(brand())}. Please do not reply to this email.`,
  });
  return sendMail({ to: inquiry.email, name: inquiry.name, subject: `We received your message - ${brand()}`, html });
};

// Superadmin's reply to an inquiry. Returns { ok, reason } so the dashboard can show why it failed.
export const sendContactReply = async (inquiry, replyText) => {
  if (!inquiry.email) return { ok: false, reason: 'no_email' };
  if (!emailReady()) return { ok: false, reason: 'email_disabled' };
  const body = `
    ${section('Our reply', `<tr><td style="padding:10px 0;font-size:14px;color:${INK};line-height:1.7;white-space:pre-wrap;">${esc(replyText)}</td></tr>`)}
    ${section('Your original message', `<tr><td style="padding:10px 0;font-size:13px;color:${MUTED};line-height:1.7;white-space:pre-wrap;">${esc(inquiry.message)}</td></tr>`)}
    ${button(siteBase(), 'Visit GoIndiaCab')}`;
  const html = layout({
    preheader: String(replyText).slice(0, 100),
    badge: 'Reply',
    badgeColor: '#2563EB',
    title: `Hi ${esc(inquiry.name)},`,
    subtitle: `Thank you for contacting ${esc(brand())}. Here is our reply to your inquiry about <b style="color:${INK};">${esc(inquiry.subject)}</b>.`,
    body,
    footerNote: `${supportLine()}<br/>You can reply to this email or call us any time. We are available 24/7.`,
  });
  const ok = await sendMail({ to: inquiry.email, name: inquiry.name, subject: `Re: ${inquiry.subject} - ${brand()}`, html });
  return ok ? { ok: true } : { ok: false, reason: 'send_failed' };
};

// Exposed for previews / tests.
export const renderReceiptHtml = receiptHtml;
export const renderStatusHtml = statusHtml;
export const renderDriverHtml = driverTripHtml;
