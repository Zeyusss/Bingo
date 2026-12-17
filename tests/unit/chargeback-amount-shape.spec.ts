// What the chargeback panel accepts as a figure, pinned on the parser rather than through the
// screen: the panel is one caller, and the shapes below are the ones that used to be cleaned up
// into numbers nobody typed.
import { chargebackAmountOf, CHARGEBACK_AMOUNT_SHAPE } from "../../apps/admin-ui/src/utils/chargeback-amount";

const refused = (input: string) => {
  const out = chargebackAmountOf(input);
  expect(out.ok).toBe(false);
  if (!out.ok) expect(out.reason).toBe(CHARGEBACK_AMOUNT_SHAPE);
};

const accepted = (input: string, minor: number, recorded: string) => {
  expect(chargebackAmountOf(input)).toEqual({ ok: true, minor, recorded });
};

it("takes digits and at most two places, and says what it will record", () => {
  accepted("487", 48700, "487.00");
  accepted("487.9", 48790, "487.90");
  accepted("487.99", 48799, "487.99");
  accepted(" 12.05 ", 1205, "12.05");
});

it("refuses a third decimal rather than rounding it into another number", () => {
  // The old line was Math.round(Number(x) * 100): 487.999 became 488.00 and 487.994 became
  // 487.99, so the recorded figure moved in whichever direction the rounding fell.
  expect(Math.round(487.999 * 100)).toBe(48800);
  expect(Math.round(487.994 * 100)).toBe(48799);
  refused("487.999");
  refused("487.994");
  refused("0.001");
});

it("refuses a separator rather than reading its digits as the amount", () => {
  // "1,2,3" used to record 123 and "1,234" would have recorded 1234; the two are the same
  // shape to a reader and different numbers to a machine.
  refused("1,2,3");
  refused("1,234");
  refused("1 234");
});

it("refuses a sign, a second point, an exponent and anything that is not a figure", () => {
  refused("-5");
  refused("1.2.3");
  refused("1e3");
  refused("0");
  refused("0.00");
  refused("");
  refused("   ");
  refused("abc");
});
