// One function prices a case's hand refund, and both the settle route and the admin
// panel call it (row 1300). It exists because they disagreed on rendered pixels: on a
// row with no base the route paid the decision in full while the panel subtracted the
// order's whole marker, so the screen named 50.00 where the ledger recorded 300.00.
//
// The three shapes it has to tell apart, all of them real rows:
//   - a decision that recorded its base: the decision less what settled since it;
//   - a decision that did not, whose last settle is stamped no later than the decision:
//     nothing settled after it, so the whole decision is provably owed;
//   - a decision that did not, whose last settle is stamped after the decision: some
//     money moved afterwards by an amount the row does not record, and neither the
//     whole decision nor the marker-subtracted figure is honest.
import { readFileSync } from "fs";
import { join } from "path";
import { caseHandRefundPrice } from "../../packages/utils/order-status";

const DECIDED = "2026-12-09T06:00:00.000Z";

describe("a decision that recorded the marker it was written beside", () => {
  it("owes the decision less what settled since that figure", () => {
    expect(
      caseHandRefundPrice({ decisionMinor: 30000, settledMinor: 25000, settledBaseMinor: 10000 }),
    ).toEqual({ kind: "owed", owedMinor: 15000 });
  });

  it("owes the whole decision when nothing settled since it", () => {
    expect(
      caseHandRefundPrice({ decisionMinor: 30000, settledMinor: 25000, settledBaseMinor: 25000 }),
    ).toEqual({ kind: "owed", owedMinor: 30000 });
  });

  it("is covered when what settled since covers the decision", () => {
    expect(caseHandRefundPrice({ decisionMinor: 30000, settledMinor: 30000, settledBaseMinor: 0 })).toEqual({
      kind: "covered",
      settledSinceDecisionMinor: 30000,
    });
  });
});

describe("a row written before the base existed", () => {
  it("owes the whole decision when the last settle is stamped before it was decided", () => {
    // Nothing can have settled after the decision: the order's last settle is earlier
    // than the decision itself, so the base IS the marker and nothing is subtracted.
    expect(
      caseHandRefundPrice({
        decisionMinor: 30000,
        settledMinor: 25000,
        settledBaseMinor: null,
        settledAt: "2026-12-09T05:00:00.000Z",
        decidedAt: DECIDED,
      }),
    ).toEqual({ kind: "owed", owedMinor: 30000 });
  });

  it("owes the whole decision when the last settle is stamped at the very instant of the decision", () => {
    expect(
      caseHandRefundPrice({
        decisionMinor: 30000,
        settledMinor: 25000,
        settledAt: "2026-12-09T08:00:00.000Z",
        decidedAt: "2026-12-09T08:00:00.000Z",
      })
    ).toEqual({ kind: "owed", owedMinor: 30000 });
  });

  it("owes the whole decision when the order has no settle stamp at all", () => {
    expect(
      caseHandRefundPrice({
        decisionMinor: 30000,
        settledMinor: null,
        settledBaseMinor: null,
        settledAt: null,
        decidedAt: DECIDED,
      }),
    ).toEqual({ kind: "owed", owedMinor: 30000 });
  });

  it("cannot be priced when money settled after the decision by an unrecorded amount", () => {
    expect(
      caseHandRefundPrice({
        decisionMinor: 30000,
        settledMinor: 25000,
        settledBaseMinor: null,
        settledAt: "2026-12-09T07:00:00.000Z",
        decidedAt: DECIDED,
      }),
    ).toEqual({ kind: "unprovable" });
  });

  it("cannot be priced when the case does not say when it was decided", () => {
    expect(
      caseHandRefundPrice({
        decisionMinor: 30000,
        settledMinor: 25000,
        settledBaseMinor: null,
        settledAt: "2026-12-09T07:00:00.000Z",
        decidedAt: null,
      }),
    ).toEqual({ kind: "unprovable" });
  });
});

describe("a refund that completed and kept no base", () => {
  // The ordinary order of events for a decision that was paid: the case decides, the money
  // moves afterwards, and the row's last settle is therefore stamped after the decision. With
  // no base and no status the function refuses that row, correctly - it cannot say how much of
  // the marker settled before the decision. But when the status says the refund completed, the
  // row does say: the money went back, and the marker is how much.
  it("is covered by its own marker rather than refused as unprovable", () => {
    expect(
      caseHandRefundPrice({
        status: "refunded",
        decisionMinor: 30000,
        settledMinor: 30000,
        settledBaseMinor: null,
        settledAt: "2026-12-09T07:00:00.000Z",
        decidedAt: DECIDED,
      }),
    ).toEqual({ kind: "covered", settledSinceDecisionMinor: 30000 });
  });

  it("owes the difference when the marker records less than the decision", () => {
    expect(
      caseHandRefundPrice({
        status: "refunded",
        decisionMinor: 30000,
        settledMinor: 10000,
        settledBaseMinor: null,
        settledAt: "2026-12-09T07:00:00.000Z",
        decidedAt: DECIDED,
      }),
    ).toEqual({ kind: "owed", owedMinor: 20000 });
  });

  it("prices the row that settled before the decision, instead of owing the whole decision", () => {
    // The provable sub-case of the no-base branch: the settle is stamped before the decision,
    // so the old branch read the whole marker as money that arrived before the decision was
    // priced and answered "owed 30000" - on a refund whose status says it completed. That is
    // the double pay this function exists to stop, and it was a priced answer, not a refusal,
    // so this case is the one that records the change.
    expect(
      caseHandRefundPrice({
        status: "refunded",
        decisionMinor: 30000,
        settledMinor: 30000,
        settledBaseMinor: null,
        settledAt: "2026-11-30T00:00:00.000Z",
        decidedAt: DECIDED,
      }),
    ).toEqual({ kind: "covered", settledSinceDecisionMinor: 30000 });
  });

  it("answers covered with the figure when more settled than the decision asked for", () => {
    // More money moved than this decision asked for: another refund settled on the same order
    // after it. The question here is how much of THIS decision is still owed, and the answer is
    // nothing - so it is covered, and the figure travels with the answer rather than being
    // clamped to the decision. A caller that wants to see the excess can see it; one that only
    // asks "is there anything left to pay" reads the kind.
    expect(
      caseHandRefundPrice({
        status: "refunded",
        decisionMinor: 30000,
        settledMinor: 45000,
        settledBaseMinor: null,
        settledAt: "2026-12-09T07:00:00.000Z",
        decidedAt: DECIDED,
      }),
    ).toEqual({ kind: "covered", settledSinceDecisionMinor: 45000 });
  });

  it("still refuses the row that records the outcome and no money", () => {
    expect(
      caseHandRefundPrice({
        status: "refunded",
        decisionMinor: 30000,
        settledMinor: 0,
        settledBaseMinor: null,
        decidedAt: DECIDED,
      }),
    ).toEqual({ kind: "unprovable" });
  });
});

describe("a row whose status says the refund settled and which records no marker", () => {
  it("cannot be priced, because the money the provider paid is nowhere on the row", () => {
    // The double pay this closes, in the order a person would hit it: a 300.00 order, a
    // case that decided 300.00, then the provider refunds it - through the refund job or
    // the lifecycle sweep, both of which write "refunded" and the committed figure and
    // leave the marker empty (refundRecord's settled arm, order-refund-record.ts:44, and
    // settle-pending-refund.ts:292). A person then settles the case by hand.
    //
    // Read as zero, the marker made this function answer "owed 30000", so the payout sent
    // the whole 300.00 again over the provider's 300.00: 600.00 on a 300.00 order, with
    // nothing on the row to show it. It answers unprovable instead, and both callers
    // refuse and leave the row to a person.
    const row = {
      status: "refunded",
      refundedMinor: 30000,
      refundOwedMinor: null,
      refundSettledMinor: null,
      refundSettledBaseMinor: null,
      refundSettledAt: null,
    };
    expect(
      caseHandRefundPrice({
        status: row.status,
        decisionMinor: 30000,
        settledMinor: row.refundSettledMinor,
        settledBaseMinor: row.refundSettledBaseMinor,
        settledAt: row.refundSettledAt,
        decidedAt: DECIDED,
      }),
    ).toEqual({ kind: "unprovable" });
  });

  it("prices the decision as covered once the marker says what moved", () => {
    // The row after the webhook wrote the marker on a decision that recorded its base:
    // 300.00 settled against a base of 0, so the whole decision is already back.
    expect(
      caseHandRefundPrice({
        status: "refunded",
        decisionMinor: 30000,
        settledMinor: 30000,
        settledBaseMinor: 0,
        settledAt: null,
        decidedAt: DECIDED,
      }),
    ).toEqual({ kind: "covered", settledSinceDecisionMinor: 30000 });
  });

  it("still prices a queued refund whose money has not moved", () => {
    // The normal hand payout, and the reason the guard is keyed on the status rather than
    // on an absent marker alone: a reserved row with nothing settled is the shape every
    // decision leaves behind, and it owes the whole decision.
    expect(
      caseHandRefundPrice({
        status: "manual_pending",
        decisionMinor: 30000,
        settledMinor: 0,
        settledBaseMinor: 0,
        settledAt: null,
        decidedAt: DECIDED,
      }),
    ).toEqual({ kind: "owed", owedMinor: 30000 });
  });

  it("keeps the row shape the writer actually leaves", () => {
    // The row above is not invented: this is the settled arm of refundRecord, which
    // clears the reservation and the base and writes no marker. If that arm starts
    // writing the marker, this case says so and the guard above can go.
    const source = readFileSync(
      join(__dirname, "../../apps/order-service/src/utils/order-refund-record.ts"),
      "utf8",
    );
    expect(source).toContain("refundOwedMinor: null, refundSettledBaseMinor: null, refundNote: null");
    expect(source).not.toMatch(/refunded \? \{[^}]*refundSettledMinor/);
  });
});

describe("a case with no decided amount", () => {
  it("names no figure rather than a zero", () => {
    expect(caseHandRefundPrice({ decisionMinor: 0, settledMinor: 0, settledBaseMinor: 0 })).toEqual({
      kind: "no_decision",
    });
  });
});
