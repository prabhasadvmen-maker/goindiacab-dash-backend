// Phone numbers on the public website. A customer picks a country at checkout, so numbers are kept in full
// international form ("+447385955200") next to the 10-digit `passenger.mobile` used for duplicate / coupon checks.

/**
 * Full international number as "+<country code><number>". The website sends it that way ("+447385955200");
 * a bare 10-digit number (an older cached page) is taken as Indian. Returns '' when it is not a plausible number.
 */
export const toInternationalPhone = (raw) => {
  const s = String(raw || '').trim();
  const digits = s.replace(/\D/g, '');
  if (s.startsWith('+')) return digits.length >= 8 && digits.length <= 15 ? `+${digits}` : '';
  if (digits.length === 10) return `+91${digits}`;
  if (digits.length === 12 && digits.startsWith('91')) return `+${digits}`;
  return '';
};

/** The passenger's number as shown in mails / receipts: international form, or "+91 <mobile>" for older bookings. */
export const displayPhone = (passenger = {}) => passenger.mobileIntl || `+91 ${passenger.mobile || ''}`.trim();

/** The number to message or call: international form when known, else the stored 10 digits (treated as Indian). */
export const dialPhone = (passenger = {}) => passenger.mobileIntl || passenger.mobile || '';
