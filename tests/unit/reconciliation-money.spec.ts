// The money decides whether a stamped order may be completed, and what happens
// when it cannot be: a close as Cancelled, or a refusal.
//
// A hand refund in the payment provider writes no status on the order, so the
// clear route's claim still matched and the order completed with the buyer
// already paid back. These are the answers that stop it, the one that lets the
// completion through, and the line between a refund that came back in full and
// one that came back in part.
import { refundOutcome } from "../../apps/order-service/src/utils/reconciliation-money";

const order = (over: Record<string, any> = {}) => ({
  total: 300,
  refundStatus: null,
  refundedMinor: 0,
  ...over,
});

describe("refundOutcome", () => {
  it("closes an order whose record shows the whole total refunded", () => {
    const outcome = refundOutcome(order({ refundedMinor: 30000 }), "none");

    expect(outcome.kind).toBe("refunded_in_full");
    if (outcome.kind !== "refunded_in_full") throw new Error("unreachable");
    expect(outcome.refundedMinor).toBe(30000);
    expect(outcome.totalMinor).toBe(30000);
    // The note is what goes on the order, so it has to state the money - and in the
    // shared format, which puts the code after the amount so the sentence and the
    // column beside it read as one figure rather than two.
    expect(outcome.note).toMatch(/300\.00 EGP/);
  });

  it("closes it when the provider shows the refund the order does not know about", () => {
    const outcome = refundOutcome(order(), "succeeded");

    expect(outcome.kind).toBe("refunded_in_full");
    if (outcome.kind !== "refunded_in_full") throw new Error("unreachable");
    // The provider paid the order's whole share; the order's own field stays as
    // it is and is only read here.
    expect(outcome.refundedMinor).toBe(30000);
    expect(outcome.completionRefusal).toMatch(/provider shows a refund/);
  });

  it("refuses a partial refund rather than closing the order", () => {
    const outcome = refundOutcome(order({ refundedMinor: 10000 }), "none");

    expect(outcome.kind).toBe("refused");
    if (outcome.kind !== "refused") throw new Error("unreachable");
    expect(outcome.reason).toBe("partial");
    expect(outcome.completionRefusal).toMatch(/came back in part: 100\.00 EGP of the 300\.00 EGP taken/);
  });

  it("refuses a refund it cannot measure against a total", () => {
    // Money recorded, no total to compare it against: full or partial cannot be
    // said, so it is not closed.
    const outcome = refundOutcome(order({ total: null, refundedMinor: 48700 }), "none");
    expect(outcome.kind).toBe("refused");
    if (outcome.kind !== "refused") throw new Error("unreachable");
    expect(outcome.reason).toBe("unknown_amount");
    // The provider saying "refunded" is not proof of the amount either when
    // there is no total to compare it with.
    expect(refundOutcome(order({ total: null }), "succeeded").kind).toBe("refused");
    // An order with no total and nothing refunded is untouched, and completes.
    expect(refundOutcome(order({ total: null }), "none").kind).toBe("none");
  });

  it("refuses for every state that means the money is going back", () => {
    for (const refundStatus of ["pending", "manual", "manual_pending"]) {
      const outcome = refundOutcome(order({ refundStatus }), "none");
      expect(outcome.kind).toBe("refused");
      if (outcome.kind !== "refused") throw new Error("unreachable");
      expect(outcome.reason).toBe("in_flight");
      expect(outcome.completionRefusal).toMatch(/already in the refund path/);
    }
  });

  it("refuses a payment under a bank dispute, and says the bank has it rather than a refund path", () => {
    // The third vocabulary this column spoke: this reader answered "none" for a
    // disputed order, so the completion decision treated it as having no refund
    // on it while case-decision refused the same order.
    const outcome = refundOutcome(order({ refundStatus: "disputed" }), "none");
    expect(outcome.kind).toBe("refused");
    if (outcome.kind !== "refused") throw new Error("unreachable");
    expect(outcome.reason).toBe("in_flight");
    expect(outcome.completionRefusal).toMatch(/bank dispute/);
    expect(outcome.completionRefusal).not.toMatch(/already in the refund path/);
  });

  // Row 478. "refunded" with no amount recorded used to answer with the
  // in-flight sentence, which told an admin money was still moving when nothing
  // was and named no step - so the row sat in the queue behind a refusal that
  // could never change. The refusal is right; the sentence has to say what is
  // actually missing and what a person does about it.
  it("says the amount is missing, not that money is moving, when a refunded order records none", () => {
    const outcome = refundOutcome(order({ refundStatus: "refunded" }), "none");
    expect(outcome.kind).toBe("refused");
    if (outcome.kind !== "refused") throw new Error("unreachable");
    expect(outcome.reason).toBe("refunded_without_amount");
    expect(outcome.completionRefusal).not.toMatch(/already in the refund path/);
    expect(outcome.completionRefusal).toMatch(/no amount is recorded/);
    expect(outcome.completionRefusal).toMatch(/Nothing is still moving/);
    expect(outcome.completionRefusal).toMatch(/this screen cannot record it/);
  });

  it("refuses while a refund is in flight at the provider", () => {
    const outcome = refundOutcome(order(), "inflight");
    expect(outcome.kind).toBe("refused");
    if (outcome.kind !== "refused") throw new Error("unreachable");
    expect(outcome.completionRefusal).toMatch(/in flight/);
  });

  it("lets the completion through when the provider says nothing has gone back", () => {
    expect(refundOutcome(order({ refundStatus: null }), "none").kind).toBe("none");
    // The empty status is what a row written before the column existed carries.
    expect(refundOutcome(order({ refundStatus: "" }), "none").kind).toBe("none");
  });

  // Row 1133, and the line this replaces is the assumption the row overturns: it read a
  // status nobody recognises as "not a refund either", which completed the order on a
  // value no writer had classified. The old fixture was "unattributed", which no writer
  // puts on this column - it stood for whatever the next writer adds, and that refuses.
  it("refuses a refund status it does not know rather than reading it as no refund", () => {
    const outcome = refundOutcome(order({ refundStatus: "part_settled" }), "none");
    expect(outcome.kind).toBe("refused");
    if (outcome.kind !== "refused") throw new Error("unreachable");
    expect(outcome.reason).toBe("unrecognised_refund_status");
    expect(outcome.completionRefusal).toContain("part_settled");
    expect(outcome.completionRefusal).toMatch(/has to be one this check knows/);
  });

  // Row 1168. An "unknown" provider answer is not the provider answering "nothing". This
  // arm used to return `none`, so a rail with no refund listing completed the order with
  // the question never put - and a hand refund on that rail could never be seen.
  it("refuses when the provider's answer is unknown and the order records nothing", () => {
    const outcome = refundOutcome(order(), "unknown");

    expect(outcome.kind).toBe("refused");
    if (outcome.kind !== "refused") throw new Error("unreachable");
    expect(outcome.reason).toBe("unaskable");
    // What is known: the order's own record shows no refund. What is not: whether the
    // provider returned any of the money. The sentence names no cause, because "unknown"
    // covers six different situations and four of them are not an outage.
    expect(outcome.completionRefusal).toMatch(/record shows no refund/);
    expect(outcome.completionRefusal).toMatch(/could not be established/);
    expect(outcome.completionRefusal).not.toMatch(/nothing came back/i);
    expect(outcome.completionRefusal).not.toMatch(/cannot be asked|could not be read/);
  });

  // And an unaskable provider does not overrule the order's own record: when that record
  // says something, it still decides the row.
  it("still reads the order's own record when the provider's answer is unknown", () => {
    expect(refundOutcome(order({ refundedMinor: 30000 }), "unknown").kind).toBe("refunded_in_full");
    const inFlight = refundOutcome(order({ refundStatus: "pending" }), "unknown");
    expect(inFlight.kind).toBe("refused");
    if (inFlight.kind !== "refused") throw new Error("unreachable");
    expect(inFlight.reason).toBe("in_flight");
  });
});
