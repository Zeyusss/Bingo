// The money decides whether a stamped order may be completed, and what happens
// when it cannot be: a close as Cancelled, or a refusal.
//
// A hand refund in the payment provider writes no status on the order, so the
// clear route's claim still matched and the order completed with the buyer
// already paid back. These are the answers that stop it, the one that lets the
// completion through, and the line between a refund that came back in full and
// one that came back in part.
import { recordRefusalForQueue, refundOutcome } from "../../apps/order-service/src/utils/reconciliation-money";

const order = (over: Record<string, any> = {}) => ({
  total: 300,
  refundStatus: null,
  refundedMinor: 0,
  ...over,
});

describe("refundOutcome", () => {
  it("closes an order whose record shows the whole total refunded", () => {
    const outcome = refundOutcome(order({ refundedMinor: 30000 }), { state: "none" });

    expect(outcome.kind).toBe("refunded_in_full");
    if (outcome.kind !== "refunded_in_full") throw new Error("unreachable");
    expect(outcome.refundedMinor).toBe(30000);
    expect(outcome.totalMinor).toBe(30000);
    // The note is what goes on the order, so it has to state the money - and in the
    // shared format, which puts the code after the amount so the sentence and the
    // column beside it read as one figure rather than two.
    expect(outcome.note).toMatch(/300\.00 EGP/);
  });

  it("names the missing amount on a padded refunded row, rather than a decision it cannot name", () => {
    // The status is read through `stateOf` (packages/utils/refund-in-flight.ts), and it decides this
    // row: no amount recorded, and the column says the money went back. Read raw, "refunded " misses
    // `status === "refunded"` and `REFUND_DECIDED_STATES.includes(status)`, so the row falls past both
    // arms and the refusal names something other than the fact that the amount is what is missing.
    const outcome = refundOutcome(order({ refundStatus: "refunded ", refundedMinor: 0 }), { state: "none" });

    expect(outcome.kind).toBe("refused");
    if (outcome.kind !== "refused") throw new Error("unreachable");
    expect(outcome.reason).toBe("refunded_without_amount");
    expect(outcome.completionRefusal).toMatch(/marked refunded, but no amount is recorded/);
  });

  it("prints the in-flight refusal for the queue on a padded pending row", () => {
    // The queue's own read of the same column, through the same normaliser. Read raw, "pending " is
    // not a decided state, the record raises no refusal, and the queue says nothing about a refund
    // that is moving.
    const refusal = recordRefusalForQueue(order({ refundStatus: "pending ", refundedMinor: 0 }));

    expect(refusal).not.toBeNull();
    expect(refusal?.code).toBeTruthy();
    expect(refusal?.sentence).toMatch(/refund path|bank dispute|could not be read/);
  });

  it("closes it when the provider shows the refund the order does not know about", () => {
    const outcome = refundOutcome(order(), { state: "succeeded", refundIds: [] });

    expect(outcome.kind).toBe("refunded_in_full");
    if (outcome.kind !== "refunded_in_full") throw new Error("unreachable");
    // The provider paid the order's whole share; the order's own field stays as
    // it is and is only read here.
    expect(outcome.refundedMinor).toBe(30000);
    expect(outcome.completionRefusal).toMatch(/provider shows a refund/);
  });

  it("refuses a partial refund rather than closing the order", () => {
    const outcome = refundOutcome(order({ refundedMinor: 10000 }), { state: "none" });

    expect(outcome.kind).toBe("refused");
    if (outcome.kind !== "refused") throw new Error("unreachable");
    expect(outcome.reason).toBe("partial");
    expect(outcome.completionRefusal).toMatch(/came back in part: 100\.00 EGP of the 300\.00 EGP taken/);
  });

  it("refuses a refund it cannot measure against a total", () => {
    // Money recorded, no total to compare it against: full or partial cannot be
    // said, so it is not closed.
    const outcome = refundOutcome(order({ total: null, refundedMinor: 48700 }), { state: "none" });
    expect(outcome.kind).toBe("refused");
    if (outcome.kind !== "refused") throw new Error("unreachable");
    expect(outcome.reason).toBe("unknown_amount");
    // The provider saying "refunded" is not proof of the amount either when
    // there is no total to compare it with.
    expect(refundOutcome(order({ total: null }), { state: "succeeded", refundIds: [] }).kind).toBe("refused");
    // An order with no total and nothing refunded is untouched, and completes.
    expect(refundOutcome(order({ total: null }), { state: "none" }).kind).toBe("none");
  });

  it("refuses for every state that means the money is going back", () => {
    for (const refundStatus of ["pending", "manual", "manual_pending"]) {
      const outcome = refundOutcome(order({ refundStatus }), { state: "none" });
      expect(outcome.kind).toBe("refused");
      if (outcome.kind !== "refused") throw new Error("unreachable");
      expect(outcome.reason).toBe("in_flight");
      expect(outcome.completionRefusal).toMatch(/already in the refund path/);
    }
  });

  it("says the provider was not read for an unverified refund, and does not say the money is moving", () => {
    // "unverified" is a committed refund whose provider answer is missing. The refusal is the
    // same as any other decided status, but the sentence may not say the money is in the refund
    // path: nobody has read whether it went back. It names the fact that is missing, not a
    // movement that may not have happened.
    const outcome = refundOutcome(order({ refundStatus: "unverified" }), { state: "none" });
    expect(outcome.kind).toBe("refused");
    if (outcome.kind !== "refused") throw new Error("unreachable");
    expect(outcome.reason).toBe("in_flight");
    expect(outcome.completionRefusal).toBe(
      "This order's refund was committed and the payment provider could not be read, so nobody knows yet whether the money went back. Completing it would deliver an order whose money may already be with the buyer."
    );
    expect(outcome.completionRefusal).not.toMatch(/already in the refund path/);
  });

  it("refuses a payment under a bank dispute, and says the bank has it rather than a refund path", () => {
    // The third vocabulary this column spoke: this reader answered "none" for a
    // disputed order, so the completion decision treated it as having no refund
    // on it while case-decision refused the same order.
    const outcome = refundOutcome(order({ refundStatus: "disputed" }), { state: "none" });
    expect(outcome.kind).toBe("refused");
    if (outcome.kind !== "refused") throw new Error("unreachable");
    expect(outcome.reason).toBe("in_flight");
    expect(outcome.completionRefusal).toMatch(/bank dispute/);
    expect(outcome.completionRefusal).not.toMatch(/already in the refund path/);
  });

  it("says the chargeback was lost when the loss is recorded, and stops calling it a dispute", () => {
    // "disputed" is written by the dispute handler on the outcome where the question is closed:
    // the bank ruled and the platform lost. It stays on the row until a person records the loss on
    // the reconciliation queue, and the status alone cannot tell that row from one the bank is
    // still deciding. Read from the status alone, this sentence told a person the bank was taking
    // money it had already taken.
    const outcome = refundOutcome(
      order({
        refundStatus: "disputed",
        refundedMinor: 30000,
        chargebackLostAt: new Date("2026-12-09T10:00:00Z"),
      }),
      { state: "none" },
    );

    expect(outcome.kind).toBe("refused");
    if (outcome.kind !== "refused") throw new Error("unreachable");
    expect(outcome.reason).toBe("in_flight");
    expect(outcome.completionRefusal).toMatch(/was lost to a chargeback, which is recorded on the order/);
    expect(outcome.completionRefusal).toMatch(/already returned the money to the buyer/);
    expect(outcome.completionRefusal).not.toMatch(/bank dispute/);
    expect(outcome.completionRefusal).not.toMatch(/is taking back/);
  });

  it("says the same on a lost chargeback that records no amount, and keeps the dispute sentence for one still open", () => {
    // The amount is the other half of the loss record (chargebackLossRecorded reads either), and
    // this is the arm a row with no recorded refund takes: it has nothing to compare, so the
    // status was the only thing it read before.
    const lost = refundOutcome(order({ refundStatus: "disputed", chargebackLostMinor: 30000 }), {
      state: "none",
    });
    expect(lost.kind).toBe("refused");
    if (lost.kind !== "refused") throw new Error("unreachable");
    expect(lost.reason).toBe("in_flight");
    expect(lost.completionRefusal).toMatch(/was lost to a chargeback, which is recorded on the order/);
    expect(lost.completionRefusal).not.toMatch(/bank dispute/);

    // A dispute with no loss recorded is still the bank's to decide, and the sentence for that is
    // the one this reader shipped: the new read must not take it away.
    const open = refundOutcome(order({ refundStatus: "disputed" }), { state: "none" });
    expect(open.kind).toBe("refused");
    if (open.kind !== "refused") throw new Error("unreachable");
    expect(open.completionRefusal).toMatch(/under a bank dispute/);
  });

  // The expiry writer records the whole total on an order whose refund a person still owes
  // the buyer (settle-pending-refund.ts), so a decided status and a full recorded amount
  // arrive together. Read separately each looks answered - the status says a decision
  // exists, the amount says the whole total came back - and the suite pinned each axis
  // alone, which is why the cross survived: with refundedMinor left at 0 the decided-states
  // arm was only ever exercised with nothing recorded, and a full amount was only ever
  // exercised with no status. Together they say the money has not left, and the clear used
  // to close the order and stamp "records 300.00 EGP refunded" into refundNote.
  it("refuses a decided order that records the full total and still owes the buyer", () => {
    const outcome = refundOutcome(
      order({ refundStatus: "manual", refundedMinor: 30000, refundOwedMinor: 15000 }),
      { state: "none" },
    );

    expect(outcome.kind).toBe("refused");
    if (outcome.kind !== "refused") throw new Error("unreachable");
    expect(outcome.reason).toBe("owed_to_buyer");
    // The sentence names the debt, not the status: "in the refund path (manual)" would
    // describe money still moving when what is recorded is money that never moved.
    expect(outcome.completionRefusal).toMatch(/still owes 150\.00 EGP to the buyer/);
    expect(outcome.completionRefusal).not.toMatch(/already in the refund path/);
  });

  it("names the settled figure on the status arm, where no debt figure sits beside it", () => {
    const decided = refundOutcome(
      order({ refundStatus: "pending", refundedMinor: 30000, refundSettledMinor: 20000 }),
      { state: "none" },
    );
    expect(decided.kind).toBe("refused");
    if (decided.kind !== "refused") throw new Error("unreachable");
    expect(decided.completionRefusal).toMatch(/200\.00 EGP of that has settled/);
    expect(decided.completionRefusal).toMatch(/the rest is committed and has not moved/);
    expect(decided.completionRefusal).not.toMatch(/No settled amount is recorded/);
  });

  it("names what is still owed on a LEGACY cap that holds the whole total", () => {
    // The legacy shape: a row written before the base existed carries the whole order total in
    // refundOwedMinor beside a settled marker (300.00 owed beside 200.00 settled). The cap is not
    // the answer here, so what a person still has to send is the cap less the money that moved,
    // which is 100.00. The sentence used to print 300.00, an amount nobody can act on and one that
    // disagreed with every other reader of the same row.
    //
    // The CURRENT writer does not produce this shape - see the next case - so this one is a
    // reader pinned against data already in the database, not against what the sweep writes now.
    const outcome = refundOutcome(
      order({
        refundStatus: "manual",
        refundedMinor: 30000,
        refundOwedMinor: 30000,
        refundSettledMinor: 20000,
      }),
      { state: "none" },
    );
    expect(outcome.kind).toBe("refused");
    if (outcome.kind !== "refused") throw new Error("unreachable");
    expect(outcome.reason).toBe("owed_to_buyer");
    expect(outcome.completionRefusal).toMatch(/still owes 100\.00 EGP to the buyer/);
    // The recorded total stays beside it: it is what makes the row look refunded.
    expect(outcome.completionRefusal).toMatch(/against 300\.00 EGP of the 300\.00 EGP refunded/);
  });

  it("refuses with what the base says is owed, through the reader the clear calls", () => {
    // The discriminating shape, asked through `refundOutcome` rather than the helper, because
    // this is the path that fails if the base stops reaching the clear: cap 150, base 100,
    // marker 200 is 50 with the base and 100 without, and cap 100 / base 200 / marker 240
    // cannot tell the two formulas apart. The status is "refunded" on purpose - the debt arm
    // runs before the status arm, and a row flipped to refunded with the debt left on it is
    // exactly the row the gate in `refundStillOwedMinor` answers zero for.
    const outcome = refundOutcome(
      order({
        refundStatus: "refunded",
        refundedMinor: 30000,
        refundOwedMinor: 15000,
        refundSettledMinor: 20000,
        refundSettledBaseMinor: 10000,
      }),
      { state: "none" },
    );

    expect(outcome.kind).toBe("refused");
    if (outcome.kind !== "refused") throw new Error("unreachable");
    expect(outcome.reason).toBe("owed_to_buyer");
    expect(outcome.completionRefusal).toMatch(/still owes 50\.00 EGP to the buyer/);
  });

  it("names the same 100.00 on the cap and base the current writer records", () => {
    // What settlePendingRefund writes today for the same starting example: the debt is computed
    // first, so refundOwedMinor already holds 100.00, and the marker it stood at (200.00) is
    // stamped as the base (settle-pending-refund.ts:313, :519-524). The base is what keeps a
    // settle that lands after the decision from being subtracted twice, so the answer is the cap
    // and not the cap less the marker - 100.00 either way, which is what makes the reader safe on
    // data the system writes now rather than only on the legacy shape.
    const outcome = refundOutcome(
      order({
        refundStatus: "manual",
        refundedMinor: 30000,
        refundOwedMinor: 10000,
        refundSettledMinor: 20000,
        refundSettledBaseMinor: 20000,
      }),
      { state: "none" },
    );
    expect(outcome.kind).toBe("refused");
    if (outcome.kind !== "refused") throw new Error("unreachable");
    expect(outcome.reason).toBe("owed_to_buyer");
    expect(outcome.completionRefusal).toMatch(/still owes 100\.00 EGP to the buyer/);
  });

  it("refuses every decided status but refunded when the full total is recorded", () => {
    // The cross the suite never had: a decided status AND a recorded amount at the total. Every
    // one of these read as refunded_in_full before the guard, and the clear closed the order and
    // stamped that reading into refundNote.
    //
    // "disputed" needs no writer change to reach: the dispute write accepts an order whose
    // refundStatus is empty (orders.ts refuses refunded, pending, manual and manual_pending, and
    // disputed is not among them), so an order with a full recorded amount and no status becomes
    // disputed and then reads as fully refunded while the bank is taking the money back.
    for (const refundStatus of ["pending", "manual", "manual_pending", "disputed"]) {
      const outcome = refundOutcome(order({ refundStatus, refundedMinor: 30000 }), { state: "none" });

      expect(outcome.kind).toBe("refused");
      if (outcome.kind !== "refused") throw new Error("unreachable");
      expect(outcome.reason).toBe("in_flight");
      // Neither sentence may say money is in the refund path: on a row where nothing is moving,
      // that would be a true refusal carrying a false reason.
      expect(outcome.completionRefusal).not.toMatch(/already in the refund path/);
      expect(outcome.completionRefusal).toMatch(
        refundStatus === "disputed"
          ? /bank dispute/
          : /No settled amount is recorded on it, so the figure is the amount committed/,
      );
    }
  });

  it("names the missing provider read, not the status token, when an unverified order records an amount", () => {
    // The arm above the amount check, on the row an unverified status reaches with a figure on it.
    // Its generic sentence printed the raw column value - `its refund status is "unverified"` - to
    // an admin, which is the defect this series fixed on the admin order screen.
    const outcome = refundOutcome(
      order({ refundStatus: "unverified", refundedMinor: 10000 }),
      { state: "none" }
    );
    expect(outcome.kind).toBe("refused");
    if (outcome.kind !== "refused") throw new Error("unreachable");
    expect(outcome.reason).toBe("in_flight");
    expect(outcome.completionRefusal).toBe(
      "This order records 100.00 EGP of the 300.00 EGP refunded, and the payment provider could not be read, so nobody knows yet whether that money went back. No settled amount is recorded on it, so the figure is the amount committed rather than money known to have moved. The clear cannot close the order as refunded."
    );
    expect(outcome.completionRefusal).not.toContain('"unverified"');
  });

  it("still closes a refunded order that records the full total", () => {
    // The guard above must not take the clear's main path with it: "refunded" is in the
    // decided-states list, so a status-only refusal would have refused this order too.
    const outcome = refundOutcome(
      order({ refundStatus: "refunded", refundedMinor: 30000 }),
      { state: "none" },
    );

    expect(outcome.kind).toBe("refunded_in_full");
    if (outcome.kind !== "refunded_in_full") throw new Error("unreachable");
    expect(outcome.refundedMinor).toBe(30000);
    expect(outcome.note).toMatch(/300\.00 EGP/);

    // The other half of the cross, and the reading the clear's main path depends on: no status
    // at all beside a full amount is still refunded in full. A refusal here would strand every
    // order whose refund a person recorded on it.
    expect(refundOutcome(order({ refundedMinor: 30000 }), { state: "none" }).kind).toBe(
      "refunded_in_full",
    );
  });

  // Row 478. "refunded" with no amount recorded used to answer with the
  // in-flight sentence, which told an admin money was still moving when nothing
  // was and named no step - so the row sat in the queue behind a refusal that
  // could never change. The refusal is right; the sentence has to say what is
  // actually missing and what a person does about it.
  it("says the amount is missing, not that money is moving, when a refunded order records none", () => {
    const outcome = refundOutcome(order({ refundStatus: "refunded" }), { state: "none" });
    expect(outcome.kind).toBe("refused");
    if (outcome.kind !== "refused") throw new Error("unreachable");
    expect(outcome.reason).toBe("refunded_without_amount");
    expect(outcome.completionRefusal).not.toMatch(/already in the refund path/);
    expect(outcome.completionRefusal).toMatch(/no amount is recorded/);
    expect(outcome.completionRefusal).toMatch(/Nothing is still moving/);
    expect(outcome.completionRefusal).toMatch(/this screen cannot record it/);
  });

  it("refuses while a refund is in flight at the provider", () => {
    const outcome = refundOutcome(order(), { state: "inflight", refundIds: [] });
    expect(outcome.kind).toBe("refused");
    if (outcome.kind !== "refused") throw new Error("unreachable");
    expect(outcome.completionRefusal).toMatch(/in flight/);
  });

  it("lets the completion through when the provider says nothing has gone back", () => {
    expect(refundOutcome(order({ refundStatus: null }), { state: "none" }).kind).toBe("none");
    // The empty status is what a row written before the column existed carries.
    expect(refundOutcome(order({ refundStatus: "" }), { state: "none" }).kind).toBe("none");
  });

  // Row 1133, and the line this replaces is the assumption the row overturns: it read a
  // status nobody recognises as "not a refund either", which completed the order on a
  // value no writer had classified. The old fixture was "unattributed", which no writer
  // puts on this column - it stood for whatever the next writer adds, and that refuses.
  it("refuses a refund status it does not know rather than reading it as no refund", () => {
    const outcome = refundOutcome(order({ refundStatus: "part_settled" }), { state: "none" });
    expect(outcome.kind).toBe("refused");
    if (outcome.kind !== "refused") throw new Error("unreachable");
    expect(outcome.reason).toBe("unrecognised_refund_status");
    expect(outcome.completionRefusal).toContain("part_settled");
    expect(outcome.completionRefusal).toMatch(/has to be one this check knows/);
  });

  // Row 1168. An unanswered refund question is not the provider answering "nothing". This
  // arm used to return `none`, so a rail with no refund listing completed the order with
  // the question never put - and a hand refund on that rail could never be seen.
  it("refuses when the refund question could not be put and the order records nothing", async () => {
    const outcome = refundOutcome(order(), { state: "unaskable", why: "provider_read_failed" });

    expect(outcome.kind).toBe("refused");
    if (outcome.kind !== "refused") throw new Error("unreachable");
    expect(outcome.reason).toBe("unaskable");
    // What is known: the order's own record shows no refund. What is not: whether the
    // provider returned any of the money.
    expect(outcome.completionRefusal).toMatch(/record shows no refund/);
    expect(outcome.completionRefusal).toMatch(/could not be established/);
    expect(outcome.completionRefusal).not.toMatch(/nothing came back/i);
  });

  // Row 1190, and the line that makes the copy possible: one "unknown" was five situations
  // and the sentence could name none of them. These assert the classification, not the
  // words - a reworded sentence that still cannot tell a dead rail from a failed read is
  // the defect, so each cause has to arrive as its own value.
  it("classifies why the question could not be put, and names the rail when the rail is why", async () => {
    const rail = refundOutcome(order({ paymentMethod: "Paymob" }), {
      state: "unaskable",
      why: "rail_without_a_refund_listing",
    });
    if (rail.kind !== "refused") throw new Error("unreachable");
    expect(rail.reason).toBe("unaskable");
    expect(rail.cause).toBe("rail_without_a_refund_listing");
    // The rail's name is the fact the old sentence could not carry, and it is the one that
    // tells an operator this will not clear on its own.
    expect(rail.completionRefusal).toContain("Paymob");
    expect(rail.completionRefusal).toMatch(/no refund listing/);
    expect(rail.completionRefusal).not.toMatch(/could not be established/);

    const noIntent = refundOutcome(order(), { state: "unaskable", why: "no_payment_intent" });
    if (noIntent.kind !== "refused") throw new Error("unreachable");
    expect(noIntent.cause).toBe("no_payment_intent");
    expect(noIntent.completionRefusal).toMatch(/no payment intent/);
    // An outage is not what happened here, so nothing may say the provider was unreadable.
    expect(noIntent.completionRefusal).not.toMatch(/could not be established|could not be read/);

    const failed = refundOutcome(order(), { state: "unaskable", why: "provider_read_failed" });
    if (failed.kind !== "refused") throw new Error("unreachable");
    expect(failed.cause).toBe("provider_read_failed");
    expect(failed.completionRefusal).toMatch(/could not be established/);
  });

  // Row 1190's other half: a provider that answered, with an answer that cannot be tied to
  // this order. That is not an outage and must not be sent to one.
  it("classifies an answer it cannot attribute, and does not call it an outage", async () => {
    const noTotal = refundOutcome(order({ total: null }), {
      state: "unattributable",
      why: "no_order_total",
    });
    if (noTotal.kind !== "refused") throw new Error("unreachable");
    expect(noTotal.reason).toBe("unattributable");
    expect(noTotal.cause).toBe("no_order_total");
    expect(noTotal.completionRefusal).toMatch(/records no total/);
    expect(noTotal.completionRefusal).not.toMatch(/could not be established|could not be read/);

    const noId = refundOutcome(order(), {
      state: "unattributable",
      why: "refund_carries_no_order_id",
    });
    if (noId.kind !== "refused") throw new Error("unreachable");
    expect(noId.cause).toBe("refund_carries_no_order_id");
    expect(noId.completionRefusal).toMatch(/carries no order id/);
    expect(noId.completionRefusal).not.toMatch(/could not be established/);
  });

  // Row 1196. The provider holds this order's money in an amount, so the sentence states the
  // amount. The old answer was "unknown", which produced a sentence saying the provider's
  // figure could not be established while the provider was holding it.
  it("states the provider's figure when the money came back in part", async () => {
    const outcome = refundOutcome(order(), {
      state: "partial",
      refundIds: [],
      settledMinor: 10000,
      liveMinor: 10000,
      expectedMinor: 30000,
    });

    expect(outcome.kind).toBe("refused");
    if (outcome.kind !== "refused") throw new Error("unreachable");
    expect(outcome.reason).toBe("partial_at_provider");
    expect(outcome.completionRefusal).toMatch(/returned 100\.00 EGP of the 300\.00 EGP taken/);
    expect(outcome.completionRefusal).not.toMatch(/could not be established/);
    // A partial is not a close: nothing is written for it.
    expect(outcome.kind).not.toBe("refunded_in_full");
  });

  it("separates what is back from what is still moving when both are under the share", async () => {
    const outcome = refundOutcome(order(), {
      state: "partial",
      refundIds: [],
      settledMinor: 10000,
      liveMinor: 15000,
      expectedMinor: 30000,
    });
    if (outcome.kind !== "refused") throw new Error("unreachable");
    expect(outcome.completionRefusal).toMatch(/100\.00 EGP of the 300\.00 EGP taken/);
    expect(outcome.completionRefusal).toMatch(/50\.00 EGP more is still moving/);
  });

  it("says a refund under the share is still moving when none of it has paid out", async () => {
    const outcome = refundOutcome(order(), {
      state: "partial",
      refundIds: [],
      settledMinor: 0,
      liveMinor: 10000,
      expectedMinor: 30000,
    });
    if (outcome.kind !== "refused") throw new Error("unreachable");
    expect(outcome.reason).toBe("partial_at_provider");
    expect(outcome.completionRefusal).toMatch(/holds a refund of 100\.00 EGP/);
    expect(outcome.completionRefusal).toMatch(/still moving/);
    // Nothing came back yet, so nothing may say it did.
    expect(outcome.completionRefusal).not.toMatch(/has returned/);
  });

  // And an unanswered question does not overrule the order's own record: when that record
  // says something, it still decides the row.
  it("still reads the order's own record when the refund question could not be put", async () => {
    expect(refundOutcome(order({ refundedMinor: 30000 }), { state: "unaskable", why: "provider_read_failed" }).kind).toBe("refunded_in_full");
    const inFlight = refundOutcome(order({ refundStatus: "pending" }), { state: "unaskable", why: "provider_read_failed" });
    expect(inFlight.kind).toBe("refused");
    if (inFlight.kind !== "refused") throw new Error("unreachable");
    expect(inFlight.reason).toBe("in_flight");
  });
});
