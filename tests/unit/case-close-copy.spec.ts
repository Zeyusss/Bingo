// Row 1302. The sentence a no-refund close puts in front of the person pressing it.
//
// Two things it must never lose: that the click moves the sale and the stock, and
// that it does NOT pay the seller - completeOrders writes no seller ledger row, and
// the earning follows its own maturity path afterwards. It is also the one sentence
// that must not be shared with a status where the close moves nothing.
import {
  noRefundConfirmation,
  REPLACEMENT_SENTENCE,
} from "../../apps/admin-ui/src/utils/case-close-copy";

it("says what a no-refund close does to the order on an order awaiting payment", () => {
  const sentence = noRefundConfirmation("pending_payment");
  expect(sentence).toMatch(/sale stands/i);
  expect(sentence).toMatch(/stock is taken/i);
  expect(sentence).toMatch(/normal path/i);
  expect(sentence).toMatch(/reconciliation queue/i);
});

it("never says the click pays the seller", () => {
  const sentence = noRefundConfirmation("pending_payment");
  expect(sentence).not.toMatch(/seller is paid/i);
  // The earning is named as something that follows, not as something this does.
  expect(sentence).toMatch(/not this click/i);
});

it("says the provider decides whether the order can complete at all", () => {
  const sentence = noRefundConfirmation("pending_payment");
  expect(sentence).toMatch(/provider confirms the money was taken/i);
});

it("keeps the quiet close quiet on every other status", () => {
  for (const status of ["Paid", "Refunded", "Cancelled", null, undefined]) {
    const sentence = noRefundConfirmation(status as any);
    expect(sentence).toMatch(/left exactly as it is/i);
    expect(sentence).not.toMatch(/stock is taken/i);
    expect(sentence).not.toMatch(/sale stands/i);
  }
});

it("never dresses a replacement in the payment warning", () => {
  expect(REPLACEMENT_SENTENCE).toMatch(/no money moves/i);
  expect(REPLACEMENT_SENTENCE).not.toMatch(/stock is taken/i);
  expect(REPLACEMENT_SENTENCE).not.toMatch(/reconciliation queue/i);
});

it("the two no-refund sentences are separate strings, not one template", () => {
  expect(noRefundConfirmation("pending_payment")).not.toBe(noRefundConfirmation("Paid"));
});
