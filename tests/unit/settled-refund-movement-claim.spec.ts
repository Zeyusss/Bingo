// The counting arms used to decide "this money is already on the row" from the two id lists alone,
// and an id-less movement is in neither. `clearUnattributedRefund` records the money as a movement
// with a null refund id and puts its drift key in a different list, so a provider refund of that
// same money matched nothing and was counted again: the figure rose for money that moved once.
//
// These cases pin the rule the counting arms now share, and the asymmetry it carries. The release
// arm refuses to subtract what it cannot identify. Here the refusal would mean not recording money
// that moved, so suppression is the direction that needs proof: one entry, by id or by amount with
// the payment as a veto. Zero or several never suppress, and the several arm names its candidates.
import { countedMovementClaim } from "../../packages/utils/settled-refund-movement";

const movement = (over: Partial<{ refundId: string | null; amountMinor: number; landedMinor: number; paymentIntentId: string | null }>) => ({
  refundId: null as string | null,
  amountMinor: 5000,
  landedMinor: 5000,
  paymentIntentId: "pi_1" as string | null,
  ...over,
});

describe("countedMovementClaim", () => {
  it("claims an id-less movement of this amount on this payment, which is the shape no id list holds", () => {
    const claim = countedMovementClaim({
      movements: [movement({})],
      refundId: "re_1",
      amountMinor: 5000,
      totalMinor: 5000,
      markerMinor: 5000,
      paymentIntentId: "pi_1",
    });
    expect(claim.arm).toBe("one");
    if (claim.arm !== "one") throw new Error("unreachable");
    expect(claim.matchedBy).toBe("payment");
    expect(claim.entry.amountMinor).toBe(5000);
  });

  it("claims an entry that carries the provider's own id", () => {
    const claim = countedMovementClaim({
      movements: [movement({ refundId: "re_1" })],
      refundId: "re_1",
      amountMinor: 5000,
      totalMinor: 5000,
      markerMinor: 5000,
      paymentIntentId: "pi_1",
    });
    expect(claim.arm).toBe("one");
    if (claim.arm !== "one") throw new Error("unreachable");
    expect(claim.matchedBy).toBe("id");
  });

  it("claims nothing when no movement of that amount stands on the row", () => {
    const claim = countedMovementClaim({
      movements: [movement({ amountMinor: 7000 })],
      refundId: "re_1",
      amountMinor: 5000,
      totalMinor: 5000,
      markerMinor: 5000,
      paymentIntentId: "pi_1",
    });
    expect(claim).toEqual({ arm: "none" });
  });

  it("claims nothing when the only movement of that amount moved on another payment", () => {
    const claim = countedMovementClaim({
      movements: [movement({ paymentIntentId: "pi_2" })],
      refundId: "re_1",
      amountMinor: 5000,
      totalMinor: 5000,
      markerMinor: 5000,
      paymentIntentId: "pi_1",
    });
    expect(claim).toEqual({ arm: "none" });
  });

  it("reports both candidates rather than picking one when two id-less movements carry the amount", () => {
    const claim = countedMovementClaim({
      movements: [
        movement({ landedMinor: 5000 }),
        movement({ landedMinor: 9000 }),
      ],
      refundId: "re_1",
      amountMinor: 5000,
      totalMinor: 5000,
      markerMinor: 5000,
      paymentIntentId: "pi_1",
    });
    expect(claim.arm).toBe("several");
    if (claim.arm !== "several") throw new Error("unreachable");
    expect(claim.candidates.map((entry) => entry.landedMinor)).toEqual([5000, 9000]);
  });

  it("cannot judge when the caller knows no payment, because the amount alone is not the proof", () => {
    // The payment is the whole of the proof for an id-less entry. Two orders for 5000 with one
    // refunded is the ordinary coincidence the payment excludes, so a caller without it must not
    // suppress the count - and must not answer "none" either, which would say the row holds no such
    // movement when the truth is that nobody checked.
    const claim = countedMovementClaim({
      movements: [movement({})],
      refundId: "re_1",
      amountMinor: 5000,
      totalMinor: 5000,
      markerMinor: 5000,
      paymentIntentId: null,
    });
    expect(claim.arm).toBe("unproven");
    if (claim.arm !== "unproven") throw new Error("unreachable");
    expect(claim.why).toBe("no_payment");
    expect(claim.candidates).toHaveLength(1);
  });

  it("answers none without a payment when no movement of that amount stands on the row", () => {
    // The absence is provable whichever payment the caller brought: no entry of this amount could be
    // this refund's. Reported apart from the arm above, because they are different facts.
    const claim = countedMovementClaim({
      movements: [movement({ amountMinor: 7000 })],
      refundId: "re_1",
      amountMinor: 5000,
      totalMinor: 5000,
      markerMinor: 5000,
      paymentIntentId: null,
    });
    expect(claim).toEqual({ arm: "none" });
  });

  it("cannot judge when the only entry of that amount names no payment of its own", () => {
    const claim = countedMovementClaim({
      movements: [movement({ paymentIntentId: null })],
      refundId: "re_1",
      amountMinor: 5000,
      totalMinor: 5000,
      markerMinor: 5000,
      paymentIntentId: "pi_1",
    });
    expect(claim.arm).toBe("unproven");
    if (claim.arm !== "unproven") throw new Error("unreachable");
    expect(claim.why).toBe("entry_names_no_payment");
  });

  it("counts a movement of an amount below the order's total, because a twin of it could exist", () => {
    // Two refunds of the same amount on one payment are indistinguishable by payment and amount, so
    // the second would be suppressed and its money never recorded. A refund of the whole total cannot
    // have a twin - two of them would exceed the order - so only that shape proves uniqueness.
    const claim = countedMovementClaim({
      movements: [movement({})],
      refundId: "re_1",
      amountMinor: 5000,
      totalMinor: 9000,
      markerMinor: 5000,
      paymentIntentId: "pi_1",
    });
    expect(claim.arm).toBe("unproven");
    if (claim.arm !== "unproven") throw new Error("unreachable");
    expect(claim.why).toBe("amount_below_total");
  });

  it("reads two entries carrying the same provider id as one movement, not as several", () => {
    // A row that names the same refund twice counted it once. Calling that several would let the
    // caller record money the row already holds.
    const claim = countedMovementClaim({
      movements: [movement({ refundId: "re_1" }), movement({ refundId: "re_1" })],
      refundId: "re_1",
      amountMinor: 5000,
      totalMinor: 5000,
      markerMinor: 5000,
      paymentIntentId: "pi_1",
    });
    expect(claim.arm).toBe("one");
    if (claim.arm !== "one") throw new Error("unreachable");
    expect(claim.matchedBy).toBe("id");
  });

  it("counts when the marker stands below the entry's own landed figure, because that entry is a release's record", () => {
    // A marker below the entry is not evidence of money counted on the row: it is what a release
    // leaves behind when it lowers the marker through a bare id it can match in no entry. Suppressing
    // there would leave the marker low and take away the write that would have corrected it.
    const claim = countedMovementClaim({
      movements: [movement({})],
      refundId: "re_1",
      amountMinor: 5000,
      totalMinor: 5000,
      markerMinor: 0,
      paymentIntentId: "pi_1",
    });
    expect(claim.arm).toBe("unproven");
    if (claim.arm !== "unproven") throw new Error("unreachable");
    expect(claim.why).toBe("marker_below_entry");
  });
});
