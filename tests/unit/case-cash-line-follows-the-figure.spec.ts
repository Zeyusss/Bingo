// Row 974: the buyer's cash refund line followed the case status and not the money.
//
// `caseCashRefundLineFor(state)` was handed the status alone, so a `failed` case told the buyer "you
// will still be refunded" whatever the order recorded - on a row that owed nothing as readily as on
// one that owed a figure, and naming no amount on either.
//
// The figure decides now, where the page has one. A payload without it keeps the sentence this page
// has always printed, because a sentence naming an amount the page cannot read is worse than one
// that names none.
import {
  CASE_CASH_NOTHING_OWED,
  caseCashRefundLine,
  caseCashRefundLineFor,
} from "@packages/utils/refund-copy";

it("names the figure the buyer is still owed, on a failed case", () => {
  const line = caseCashRefundLineFor("failed", 50000);

  expect(line).toContain("500.00 EGP");
  expect(line).toContain("will still be refunded");
  // The mutation that decides this case: drop the figure argument and this fails, because the line
  // goes back to the status-only promise with no amount in it.
  expect(line).not.toBe(caseCashRefundLineFor("failed"));
});

it("promises nothing when the figure says nothing is owed", () => {
  const line = caseCashRefundLineFor("failed", 0);

  expect(line).toBe(CASE_CASH_NOTHING_OWED);
  // Not the status-only promise: a row that owes nothing must not be told to expect money.
  expect(line).not.toContain("will still be refunded");
  expect(caseCashRefundLineFor("manual_pending", 0)).toBe(CASE_CASH_NOTHING_OWED);
});

it("keeps the status-only sentence when the page has no figure", () => {
  // An older payload. The sentence is the one this page printed before the change, unchanged.
  expect(caseCashRefundLineFor("failed")).toBe(caseCashRefundLine.failed);
  expect(caseCashRefundLineFor("failed", null)).toBe(caseCashRefundLine.failed);
  expect(caseCashRefundLineFor("failed", undefined)).toBe(caseCashRefundLine.failed);
});

it("leaves the settled states alone, and still answers null for a state it does not know", () => {
  // A settled refund is money the buyer already has; the figure does not change that sentence.
  expect(caseCashRefundLineFor("manual_settled", 0)).toBe(caseCashRefundLine.manual_settled);
  expect(caseCashRefundLineFor("refunded", 50000)).toBe(caseCashRefundLine.refunded);
  expect(caseCashRefundLineFor("something_else", 50000)).toBeNull();
});
