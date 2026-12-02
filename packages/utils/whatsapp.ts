// Build wa.me links. Nothing is sent from the server; the person taps the link
// and sends the message from their own WhatsApp.

// "01012345678", "+20 101 234 5678" and "0020101234567" all become "201012345678".
export const normalizePhone = (
  phone: string,
  defaultCountryCode = "20",
): string | null => {
  let digits = phone.replace(/[^\d+]/g, "");
  if (digits.startsWith("+")) {
    digits = digits.slice(1);
  } else if (digits.startsWith("00")) {
    digits = digits.slice(2);
  } else if (digits.startsWith("0")) {
    digits = defaultCountryCode + digits.slice(1);
  } else if (digits.length <= 10) {
    digits = defaultCountryCode + digits;
  }
  return digits.length >= 8 && digits.length <= 15 ? digits : null;
};

export const buildWhatsAppUrl = (phone: string, text: string): string | null => {
  const number = normalizePhone(phone);
  if (!number) return null;
  return `https://wa.me/${number}?text=${encodeURIComponent(text)}`;
};
