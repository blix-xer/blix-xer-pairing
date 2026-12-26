const PHONE_ERROR = "Enter a valid phone number with country code. You may use +, spaces, brackets, or hyphens.";

/**
 * Normalize international phone input for Baileys.
 * A 10-digit Indian mobile number (or 0-prefixed national form) is accepted
 * and normalized to the +91 country-code form without the plus sign.
 */
export function normalizePhone(value) {
  let phone = String(value ?? "").trim();
  if (!phone || !/^[+\d\s().-]+$/.test(phone)) {
    const error = new Error(PHONE_ERROR);
    error.statusCode = 400;
    error.publicMessage = error.message;
    throw error;
  }

  phone = phone.replace(/[\s().-]/g, "");
  if (phone.startsWith("+")) phone = phone.slice(1);
  if (phone.startsWith("00")) phone = phone.slice(2);

  if (/^0[6-9]\d{9}$/.test(phone)) phone = `91${phone.slice(1)}`;
  else if (/^[6-9]\d{9}$/.test(phone)) phone = `91${phone}`;

  // India uses country calling code 91 followed by a 10-digit mobile number.
  // Do not let the generic international length check accept incomplete +91 numbers.
  if (phone.startsWith("91") && !/^91[6-9]\d{9}$/.test(phone)) {
    const error = new Error(PHONE_ERROR);
    error.statusCode = 400;
    error.publicMessage = "For India, enter +91 followed by a valid 10-digit mobile number, or enter the 10-digit number alone.";
    throw error;
  }

  if (!/^\d{8,15}$/.test(phone)) {
    const error = new Error(PHONE_ERROR);
    error.statusCode = 400;
    error.publicMessage = error.message;
    throw error;
  }
  return phone;
}
