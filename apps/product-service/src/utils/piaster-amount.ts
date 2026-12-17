// A price is money in a piaster currency, so it has at most two decimals. A price
// like 30.125 is half a piaster that nobody can pay, and it is not stored, because
// every reader rounds it its own way: the session total rounds the sum once and
// the charge follows it, while each order row keeps the fraction and reads back
// rounded per row, so two shops at 30.125 are charged 60.25 and recorded as 60.26.
//
// Called on a single parsed price from a request body, never on a sum. That is
// the fact that makes the margin below defensible rather than arbitrary. Binary
// floating point puts a two-decimal price off its whole piaster count by up to
// about 9e-13 across every whole-piaster value to 100 EGP (worst at 64.01), and
// about 1e-10 up to 10,000 EGP (worst at 8192.03). So 1e-6 is orders of
// magnitude above the noise of one price a person typed and below any real
// fraction of a piaster the form could send. An accumulated total drifts far
// more (a million additions of 0.01 are off by about 1.7e-5 piasters),
// so this must not be pointed at one: it would refuse real amounts.
//
// What the margin proves: the value is whole within float noise, not that it is
// whole. It admits anything within a millionth of a piaster by construction. For
// a hand-typed price that is the right guarantee; do not read it as more.
export const PIASTER_WHOLE_TOLERANCE = 1e-6;

export const isPiasterAmount = (value: number): boolean =>
  Number.isFinite(value) &&
  Math.abs(value * 100 - Math.round(value * 100)) < PIASTER_WHOLE_TOLERANCE;

export const PIASTER_AMOUNT_MESSAGE = "must have at most 2 decimal places";

/**
 * The largest price one unit may carry, in EGP.
 *
 * The reason is arithmetic rather than commercial. The stock cap beside this one is
 * 1,000,000 units, so the worst legitimate total is 1e6 units at 1e6 EGP, which is 1e14
 * piastres - comfortably inside 2^53, so every subtotal, commission base and refund cap
 * downstream stays exactly representable rather than merely finite. A price the float can
 * still carry overflows the raw cart sum into Infinity, and an infinite total is one no
 * reader can round and no provider can be asked for.
 *
 * The ceiling is ours, not the payment provider's: there is no documented provider maximum
 * to cite, and a round number with a stated purpose is better than implying a rule we do not
 * have. It is also far above anything this marketplace sells.
 */
export const MAX_UNIT_PRICE_EGP = 1_000_000;

/**
 * Names the ceiling and the unit, because a seller who hits it has to know what to change:
 * a refusal that only says "invalid" leaves them guessing which of the two limits they met.
 */
export const PRICE_CEILING_MESSAGE = `must be ${MAX_UNIT_PRICE_EGP.toLocaleString("en-US")} EGP or less`;

export const isPriceWithinCeiling = (value: number): boolean =>
  Number.isFinite(value) && value <= MAX_UNIT_PRICE_EGP;
