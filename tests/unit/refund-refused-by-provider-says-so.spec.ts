// A provider that answers "I will not send this refund" writes `refundStatus: "manual"` plus
// `refundProviderRefusedAt` (orders.ts:6404-6480), and the buyer used to read the same sentence a
// cash dispute reads - "our team has been told and will review it" - as though a person had chosen
// to pay by hand rather than a card refund having been attempted and refused.
//
// The fix is a derived state, not a column: `refundStatusOf` answers `manual_refused` for a row
// that is `manual` and carries the stamp, through `providerRefusedRefund`, the one supported reader.
// The three cases below are the state, the leak guard, and the ordinary row that must not move.
import { refundStatusOf } from "../../packages/utils/refund-status";
import {
  HAND_REFUND_OWED_SENTENCE,
  refundLabelFor,
  refundLineFor,
} from "../../packages/utils/refund-copy";

const card = (extra: Record<string, unknown> = {}) => ({
  paymentMethod: "card",
  refundStatus: "manual",
  ...extra,
});

describe("a refund the provider refused", () => {
  it("is its own state, and says the attempt was made and refused", () => {
    const order = card({ refundProviderRefusedAt: new Date("2026-12-20T10:00:00Z") });
    expect(refundStatusOf(order)).toBe("manual_refused");
    const line = refundLineFor("manual_refused");
    // The fact the old sentence could not carry.
    expect(line).toMatch(/refused/i);
    expect(line).toMatch(/by hand/i);
    // And it is not the ordinary hand-refund sentence, which reads as a choice.
    expect(line).not.toBe(HAND_REFUND_OWED_SENTENCE);
    // The list keeps the label the queue uses for a hand payout.
    expect(refundLabelFor("manual_refused")).toBe("Refund by hand");
  });

  it("does not reach a cash order, where no provider was ever asked", () => {
    const cash = { paymentMethod: "cod", refundStatus: "manual", refundProviderRefusedAt: new Date() };
    expect(refundStatusOf(cash)).toBeNull();
  });

  it("leaves an ordinary hand refund alone, so the sentence cannot leak to the other two writers", () => {
    const order = card();
    expect(refundStatusOf(order)).toBe("manual");
    expect(refundLineFor("manual")).toBe(HAND_REFUND_OWED_SENTENCE);
    expect(refundLineFor("manual")).not.toMatch(/refused/i);
  });
});
