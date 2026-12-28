// A provider that answers "I will not send this refund" writes `refundStatus: "manual"` plus
// `refundProviderRefusedAt` (orders.ts:6404-6480), and the buyer used to read the same sentence a
// cash dispute reads - "our team has been told and will review it" - as though a person had chosen
// to pay by hand rather than a card refund having been attempted and refused.
//
// The fix is a derived state, not a column: `refundStatusOf` answers `manual_refused` for a row
// that is `manual` and carries the stamp, through `providerRefusedRefund`, the one supported reader.
// The three cases below are the state, the leak guard, and the ordinary row that must not move.
import { refundStatusOf } from "../../packages/utils/refund-status";
import { operatorRefundCaveatOf } from "../../packages/utils/operator-refund-copy";
import { providerRefusalOf } from "../../packages/utils/refund-refusal";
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
  it("is its own state, and claims neither a send nor that the money is owed", () => {
    const order = card({ refundProviderRefusedAt: new Date("2026-12-20T10:00:00Z") });
    expect(refundStatusOf(order)).toBe("manual_refused");
    const line = refundLineFor("manual_refused");
    // The facts the sentence has to carry, rather than the phrases it used to: the provider refused,
    // the buyer is told a person checks before anything is paid, and it makes neither of the two
    // claims the stamp cannot support - that a send was attempted, and that the money is still owed.
    expect(line).toMatch(/refused/i);
    expect(line).toMatch(/nothing will be paid until a person has checked/i);
    expect(line).not.toMatch(/tried to send|attempt|sent\b|sending\b|request to send/i);
    expect(line).not.toMatch(/\bowe|\bowed|\bdue\b/i);
    // And it is not the ordinary hand-refund sentence, which reads as a choice.
    expect(line).not.toBe(HAND_REFUND_OWED_SENTENCE);
    // The label distinguishes the derived state from the two states where a person genuinely owes
    // the money - it does not assert a string, because the string is what was wrong here: this case
    // shipped with `manual_refused` and pinned the hand-refund label for it. A distinction holds; a
    // copied label reds on the next copy change for no reason.
    expect(refundLabelFor("manual_refused")).not.toBe(refundLabelFor("manual"));
    expect(refundLabelFor("manual_refused")).not.toBe(refundLabelFor("manual_pending"));
    expect(refundLabelFor("manual")).toBe(refundLabelFor("manual_pending"));
  });

  it("does not call a refused check a refused send, now that the row says which it was", () => {
    // The sweep's permanent-read arm writes the stamp too, so the stamp alone cannot answer this.
    // The kind does: a refused check keeps the hand-refund state, and the buyer is not told a send
    // was refused when none was made. A row written before the column existed carries null and
    // keeps the refusal sentence, because on those rows the stamp was the cancel door's.
    const refusedCheck = card({
      refundProviderRefusedAt: new Date("2026-12-20T10:00:00Z"),
      refundRefusalKind: "refused_check",
    });
    expect(refundStatusOf(refusedCheck)).toBe("manual");
    expect(refundStatusOf(refusedCheck)).not.toBe("manual_refused");
    const refusedSend = card({
      refundProviderRefusedAt: new Date("2026-12-20T10:00:00Z"),
      refundRefusalKind: "refused_send",
    });
    expect(refundStatusOf(refusedSend)).toBe("manual_refused");
  });

  it("still warns an operator on a refused check, and says which refusal it was", () => {
    // The buyer's sentence and the operator's are different questions, and narrowing one to the send
    // must not silence the other. A refused check means nothing automatic will send this refund, so a
    // person has to check the dashboard before paying by hand - the caveat exists for exactly that,
    // and it must appear on both refusals. The headline's `refundFailed` reads the same predicate.
    const refusedCheck = card({
      refundProviderRefusedAt: new Date("2026-12-20T10:00:00Z"),
      refundRefusalKind: "refused_check",
    });
    expect(providerRefusalOf(refusedCheck)).toBe("refused_check");
    expect(operatorRefundCaveatOf(refusedCheck)).not.toBeNull();
    // And the buyer's state is still not the send's: the two answers diverge on purpose.
    expect(refundStatusOf(refusedCheck)).toBe("manual");


    const refusedSend = card({
      refundProviderRefusedAt: new Date("2026-12-20T10:00:00Z"),
      refundRefusalKind: "refused_send",
    });
    expect(providerRefusalOf(refusedSend)).toBe("refused_send");
    expect(operatorRefundCaveatOf(refusedSend)).not.toBeNull();

    // A hand refund nobody refused keeps no caveat, and an old stamped row with no kind is answered
    // from the stamp - on those rows the stamp was a send.
    expect(operatorRefundCaveatOf(card())).toBeNull();
    expect(providerRefusalOf(card())).toBeNull();
    expect(providerRefusalOf(card({ refundProviderRefusedAt: new Date("2026-12-20T10:00:00Z") }))).toBe(
      "refused_send",
    );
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

describe("the fold and the column, where they disagree", () => {
  it("does not call a refund refused on the fold alone, because the refusal is the column", () => {
    // `providerRefusedRefund` pairs the stamp with `refundStatus === "manual"`, which is the column
    // the refusal is written with. So a row whose projection folds to manual, carrying the stamp,
    // but whose column says nothing is a row where the two disagree - and this reader answers the
    // fold rather than inventing a refusal the record does not hold. The boundary is pinned here
    // because the alternative was an arm in `refundStatusOf` that could never fire.
    const foldedOnly = {
      paymentMethod: "card",
      state: { moneyState: "refund_manual" },
      refundProviderRefusedAt: new Date("2026-12-20T10:00:00Z"),
    };
    expect(refundStatusOf(foldedOnly)).toBe("manual");

    // And the row the refusal is actually written on answers the new state, from either reader.
    const written = {
      paymentMethod: "card",
      state: { moneyState: "refund_manual" },
      refundStatus: "manual",
      refundProviderRefusedAt: new Date("2026-12-20T10:00:00Z"),
    };
    expect(refundStatusOf(written)).toBe("manual_refused");
    expect(refundLineFor("manual_refused")).toMatch(/refused/i);
  });
});
