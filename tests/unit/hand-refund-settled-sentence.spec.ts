// A hand payout is one fact with two arms, and the record cannot say which rail it took.
//
// The order's `refunded` state carrying a hand payout, and a case row's `manual_settled`, are the
// same payout at two points in the record. Both used to describe a route the record does not hold:
// one said the money was handed back "in cash", the other told the buyer there was "nothing to wait
// for on a statement". `refundMethod` is derived from the payout row - a platform `cod_settlement`
// debit - not from what the buyer was handed, so a card order the team paid back by transfer reaches
// these arms too. For that buyer "in cash" is false, and "nothing to wait for on a statement" is
// false as well, because a transfer does appear on the statement of the account it reached.
//
// #1904 cut that same clause from the owed sentence, on the same reasoning, and these two arms were
// left behind. They are the same payout one step later, so they answer with the same words: one
// string, exported, so the two cannot drift into two promises about one transfer.
import { HAND_REFUND_SETTLED_SENTENCE, partialRefundNote, refundLineFor } from "../../packages/utils/refund-copy";
import { buyerRefundCopy, disputeRefundClause } from "../../apps/order-service/src/utils/buyer-refund-copy";
import {
  deriveOrderState,
  orderStatusView,
  type DerivedOrderState,
  type StoredOrderEvent,
} from "@packages/utils/order-state";

const AT = new Date("2026-12-01T10:00:00.000Z");
const ev = (seq: number, kind: string, extra: Partial<StoredOrderEvent> = {}): StoredOrderEvent => ({
  seq,
  kind,
  actorType: "system",
  at: AT,
  data: null,
  ...extra,
});

const fold = (events: StoredOrderEvent[]): DerivedOrderState => {
  const state = deriveOrderState(events);
  if (!state) throw new Error("the log folded to nothing; this row expects a state");
  return state;
};

// A refund committed and settled in full, which is the `refunded` money state.
const SETTLED = fold([
  ev(1, "order_placed"),
  ev(2, "payment_settled"),
  ev(3, "refund_committed"),
  ev(4, "refund_settled", { data: { amountMinor: 500000, full: true } }),
]);

const RAILS = ["cash", "card", "statement", "business days"];

it("answers a refunded order whose payout was recorded by hand with the settled hand sentence", () => {
  const line = refundLineFor("refunded", "cash");
  expect(line).toBe(HAND_REFUND_SETTLED_SENTENCE);
  for (const rail of RAILS) expect(line.toLowerCase()).not.toContain(rail);
});

it("answers a case row settled by hand with the same sentence, not a second version of it", () => {
  const line = refundLineFor("manual_settled");
  expect(line).toBe(HAND_REFUND_SETTLED_SENTENCE);
  for (const rail of RAILS) expect(line.toLowerCase()).not.toContain(rail);
});

it("keeps one rail-free promise across every state a hand payout passes through", () => {
  // The rule, not one sentence: owed, owed-and-being-arranged, and paid are three sentences, and
  // none of them may name a rail the record cannot see. #1904 pinned the first; these are the rest.
  const handStates = [
    refundLineFor("manual"),
    refundLineFor("manual_pending"),
    refundLineFor("manual_settled"),
    refundLineFor("refunded", "cash"),
  ];
  for (const line of handStates) {
    for (const rail of RAILS) expect(line.toLowerCase()).not.toContain(rail);
  }
  // Two distinct promises now, not three, and the difference is deliberate: `manual` and
  // `manual_pending` are one fact at two points - the money is owed and a person pays it - and only
  // the settled state says something further. `manual` used to open "the automatic refund did not go
  // through", which is false on both writers that reach it: a cash-on-delivery dispute, where there is
  // no card payment to reverse, and a row the sweep cannot watch. Sharing the owed sentence is the
  // fix; the settled sentence is what keeps this from being one sentence for everything.
  expect(new Set(handStates).size).toBe(2);
  expect(refundLineFor("manual")).toBe(refundLineFor("manual_pending"));
  expect(refundLineFor("manual_settled")).not.toBe(refundLineFor("manual"));
});

it("prints the same words on the fold path the order page renders", () => {
  const view = orderStatusView(SETTLED, { refundMethod: "cash", refundSweepStopped: null });
  expect(view.sentence).toBe(HAND_REFUND_SETTLED_SENTENCE);
  const printed = [view.sentence, ...(view.lines ?? [])].join(" ").toLowerCase();
  for (const rail of RAILS) expect(printed).not.toContain(rail);
});

it("keeps the order service's hand-payout messages rail-free as well", () => {
  // The other surface: a cancellation or a case decision tells the buyer about the same payout in the
  // order service's own copy module. One rule, so two screens cannot describe one transfer two ways.
  const messages = [
    buyerRefundCopy.manual({ lead: "Order ORD-1 was cancelled", followUp: "none", method: "cash" }).message,
    buyerRefundCopy.manual({ lead: "Order ORD-1 was cancelled", followUp: "reconciled", method: "card" }).message,
    buyerRefundCopy.refunded({ lead: "Order ORD-1 was cancelled", scope: "agreed", method: "cash" }).message,
    buyerRefundCopy.refunded({ lead: "Order ORD-1 was cancelled", method: "cash", amountMinor: 45000 }).message,
  ];
  for (const message of messages) {
    for (const rail of RAILS) expect(message.toLowerCase()).not.toContain(rail);
  }
});

it("says a cash refund has to be sent, not that it has been settled", () => {
  // The dispute resolving is what makes a refund owed, not what pays it. The arm said "is settled by
  // hand", which tells the buyer money has already moved, and the owed arm two arms below was
  // rewritten to stop saying exactly that.
  expect(disputeRefundClause.cash("buyer")).toContain("has to be sent by hand");
  expect(disputeRefundClause.cash("buyer")).not.toContain("is settled by hand");
});

it("does not tell the buyer the cash changed hands, and names whose mark the claim rests on", () => {
  // The three facts behind this clause are the cash-on-delivery method, the shop's own mark that the
  // parcel was delivered, and the buyer's report of a problem. Nothing records a collection, so "the
  // cash refund" asserted that the buyer paid - a claim the record cannot support either way.
  const buyer = disputeRefundClause.cash("buyer");
  expect(buyer).not.toMatch(/cash refund/i);
  expect(buyer).toContain("the shop marked the parcel delivered");
  // The buyer's copy makes no claim about the cash either way: `cashRemittedAt` is staff-only, and
  // one sentence has to be true whether or not the row records the remittance.
  expect(buyer).not.toContain("not recorded as collected");
  expect(buyer).not.toContain("recorded on");

  // The voices now differ, and only where they must: the seller made the mark, so the seller's copy
  // attributes it to them rather than telling them what their own shop did.
  const seller = disputeRefundClause.cash("seller");
  expect(seller).toContain("you marked the parcel delivered");
  expect(seller).not.toContain("the shop marked the parcel delivered");
  // Everything else is one sentence for both readers, which is the rule this clause was written to.
  expect(buyer.replace("the shop", "")).toContain("marked the parcel delivered");
  expect(seller).toContain("the refund has to be sent by hand");
});

it("reads the row's remittance record in the seller's voice and leaves the buyer one sentence", () => {
  // `cashRemittedAt` is a column on the order, written by `recordCashRemittance`, and the order is
  // fetched whole at the notice site. The seller's arm reads it, dated; the buyer's arm is one
  // sentence in both cases, because the column is staff-only and a date in a refund notice reads as
  // progress on a refund that has not been sent.
  const buyerUnrecorded = disputeRefundClause.cash("buyer", { cashRecordedOn: null });
  const buyerRecorded = disputeRefundClause.cash("buyer", { cashRecordedOn: "3 January 2027" });
  expect(buyerRecorded).toBe(buyerUnrecorded);
  expect(buyerRecorded).not.toContain("recorded on");
  expect(buyerRecorded).not.toContain("not recorded as collected");
  expect(buyerRecorded).toContain("the shop marked the parcel delivered");
  expect(buyerRecorded).toContain("the refund has to be sent by hand");

  const sellerUnrecorded = disputeRefundClause.cash("seller", { cashRecordedOn: null });
  expect(sellerUnrecorded).toContain("the cash is not recorded as collected");
  expect(sellerUnrecorded).not.toContain("recorded on");

  const recordedSeller = disputeRefundClause.cash("seller", { cashRecordedOn: "3 January 2027" });
  expect(recordedSeller).toContain("you marked the parcel delivered");
  expect(recordedSeller).toContain("recorded on 3 January 2027");
  expect(recordedSeller).not.toContain("not recorded as collected");
});

it("keeps the dispute notice's hand clause rail-free in both voices", () => {
  // The third notification that describes a hand payout: the dispute decision is read by the buyer
  // and the seller, so the clause has two voices. Both may say who pays; neither may name a rail or
  // a provider schedule, because the record holds neither.
  for (const voice of ["buyer", "seller"] as const) {
    const clause = disputeRefundClause.owed(voice);
    // The habitual spelling the module's owed sentence uses, not a second spelling of it: the buyer
    // reads "pays these back", the seller "pays it back to the buyer", and both end the same way.
    expect(clause).toContain("Our team pays");
    expect(clause).toContain("by hand rather than through");
    for (const rail of RAILS) expect(clause.toLowerCase()).not.toContain(rail);
  }
  // The voices are still different sentences, not one text with a pronoun swapped.
  expect(disputeRefundClause.owed("buyer")).not.toBe(disputeRefundClause.owed("seller"));
});

// A partial refund on a hand-paid order: the amount line stays, the provider note does not.
const PARTIAL = fold([
  ev(1, "order_placed"),
  ev(2, "payment_settled"),
  ev(3, "refund_committed"),
  ev(4, "refund_settled", { data: { amountMinor: 15000, full: false } }),
]);

it("drops the provider note from a partial refund on a hand payout, and keeps it on a card one", () => {
  const cash = orderStatusView(PARTIAL, {
    refundMethod: "cash",
    totalMajor: 500,
    refundSweepStopped: null,
  });
  const card = orderStatusView(PARTIAL, {
    refundMethod: "card",
    totalMajor: 500,
    refundSweepStopped: null,
  });
  // The amount that came back is the same fact on both, and it is still printed on both.
  expect(cash.lines.join(" ")).toContain("150.00 EGP of 500.00 EGP has been refunded");
  expect(card.lines.join(" ")).toContain("150.00 EGP of 500.00 EGP has been refunded");
  // The note is a provider promise - it appears in a bank or wallet when the provider completes it -
  // and a hand payout has no provider to complete anything, so it is the card reading only.
  expect(card.lines).toContain(partialRefundNote);
  expect(cash.lines).not.toContain(partialRefundNote);
  expect(cash.lines.join(" ")).not.toContain("depending on your provider");
});

it("promises no message and no deadline on a hand payout that has not been paid yet", () => {
  // Neither promise has a mechanism: the settle route writes no buyer notification, and the window
  // constant is read by no job. The words say only what is true on both follow-up paths.
  for (const followUp of ["none", "reconciled"] as const) {
    const message = buyerRefundCopy.pending({ lead: "Order ORD-1 was cancelled", followUp, method: "cash" }).message;
    expect(message).toContain("Our team pays these back by hand rather than through your payment method.");
    for (const promise of ["will tell you", "within a day", "takes over", "business days"]) {
      expect(message.toLowerCase()).not.toContain(promise);
    }
  }
});
