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

describe("a case with no decided amount", () => {
  it("names no figure rather than a zero", () => {
    expect(caseHandRefundPrice({ decisionMinor: 0, settledMinor: 0, settledBaseMinor: 0 })).toEqual({
      kind: "no_decision",
    });
  });
});
