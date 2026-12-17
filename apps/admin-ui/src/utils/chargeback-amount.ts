/**
 * What the chargeback panel accepts as a figure, and what it will record.
 *
 * The panel used to read the field with `Number(String(value).replace(/,/g, ""))` and
 * `Math.round(amount * 100)`, which is lossy in two ways at once and silent about both. A
 * third decimal was rounded to the nearest piastre and recorded as the amount - 487.999 was
 * recorded as 488.00, 487.994 as 487.99 - so the operator's figure silently became a
 * different one, in whichever direction the rounding fell. And a separator was stripped:
 * "1,2,3" recorded 123. On the one action in the admin app that nothing can undo, an
 * operator could type a figure and have a different one written with nothing on the screen
 * saying so.
 *
 * So the shape is strict and it is stated: digits, and at most one decimal point with at
 * most two places after it. Everything else - a comma, a space, a sign, a second point, a
 * third decimal - is refused with the sentence below rather than cleaned up into a number
 * nobody typed. Thousands separators are not supported on purpose: "1,234" and "1,2,3" are
 * the same shape to a reader and different numbers to a machine, and this is not a place to
 * guess which one the person meant.
 *
 * The minor figure is built from the digits rather than from a float multiply. That is not a
 * claim that the multiply was wrong inside this shape - a comparison over every two-place value
 * from 0 to 2000.99 found no mismatch, leading and trailing zeros and the non-representable
 * hundredths included - it is that the argument stops depending on that agreement continuing to
 * hold. The range is stated rather than a count of it: a count is a number a reader has to
 * trust, and this note has already carried one that was wrong. What the strict shape buys is that this never has to
 * round at all: every input that would need rounding is refused before it reaches here, so the
 * figure echoed and the figure recorded are the digits that were typed.
 */

// The shape, in one place. The refusal below and the hint under the field both render this
// phrase, so a reader of the field and a reader of a refusal are reading one sentence with two
// readers rather than two literals that happen to match today.
export const CHARGEBACK_AMOUNT_HINT = "digits with at most two decimal places, like 487 or 487.99";

export const CHARGEBACK_AMOUNT_SHAPE = `Enter the amount as ${CHARGEBACK_AMOUNT_HINT}. Nothing was sent.`;

export type ChargebackAmount =
  | { ok: true; minor: number; recorded: string }
  | { ok: false; reason: string };

const SHAPE = /^(\d+)(?:\.(\d{1,2}))?$/;

export const chargebackAmountOf = (input: string): ChargebackAmount => {
  const text = String(input ?? "").trim();
  if (!text) return { ok: false, reason: CHARGEBACK_AMOUNT_SHAPE };
  const match = SHAPE.exec(text);
  if (!match) return { ok: false, reason: CHARGEBACK_AMOUNT_SHAPE };
  const whole = Number(match[1]);
  const places = match[2] ?? "";
  const minor = whole * 100 + Number(places.padEnd(2, "0"));
  if (!Number.isSafeInteger(minor) || minor <= 0) {
    return { ok: false, reason: CHARGEBACK_AMOUNT_SHAPE };
  }
  // What the record will carry, in the same form every other money figure on this screen
  // takes: two places, no separators, no currency word - the field's own label says EGP.
  const recorded = `${whole}.${places.padEnd(2, "0")}`;
  return { ok: true, minor, recorded };
};
