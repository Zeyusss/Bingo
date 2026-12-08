import { walletBalanceOf } from "@packages/utils/seller-ledger";

const PAST = new Date(Date.now() - 3600_000);
const FUTURE = new Date(Date.now() + 10 * 24 * 3600_000);
const credit = (orderId: string, amountMinor: number, availableAt: Date) => ({
  orderId, entryType: "sale_earning", direction: "credit", amountMinor, availableAt,
});
const reversal = (orderId: string, amountMinor: number) => ({
  orderId, entryType: "sale_reversal", direction: "debit", amountMinor, availableAt: PAST,
});
const at = (rows: any[], opts: any = {}) =>
  walletBalanceOf(rows as any, { now: new Date(), heldMinor: 0, pendingRequestMinor: 0, refundReservedMinor: 0, ...opts });

// The reviewer's fixture: X frozen and refunded, its credit matured and its reversal
// written; Y not frozen, its credit ten days out. X's money went back to the buyer and Y's
// is not withdrawable yet, so nothing is available - and Y's 9000 is still pending.
it("charges a reversal to the order whose credit it took back", () => {
  const b = at([credit("X", 9000, PAST), reversal("X", 9000), credit("Y", 9000, FUTURE)]);
  expect(b.availableMinor).toBe(0);
  expect(b.pendingReleaseMinor).toBe(9000);
});

// The second audit's fixture: A matured and refunded and frozen; B 6000 still pending.
it("does not spend B's immature credit on A's reversal", () => {
  const b = at([credit("A", 9000, PAST), reversal("A", 9000), credit("B", 6000, FUTURE)]);
  expect(b.availableMinor).toBe(0);
  expect(b.pendingReleaseMinor).toBe(6000);
});

// A refund landing on the order's own unreleased credit keeps today's behaviour: it comes
// off that credit, not off available, so the seller never sees "coming on the 12th" beside
// a negative available.
it("still nets a refund against the same order's pending credit", () => {
  const b = at([credit("X", 9000, FUTURE), reversal("X", 4000)]);
  expect(b.availableMinor).toBe(0);
  expect(b.pendingReleaseMinor).toBe(5000);
});

it("nets a chargeback against the same order's pending credit", () => {
  const chargeback = { orderId: "X", entryType: "chargeback_loss", direction: "debit", amountMinor: 9000, availableAt: PAST };
  const b = at([credit("X", 9000, FUTURE), chargeback]);
  expect(b.availableMinor).toBe(0);
  expect(b.pendingReleaseMinor).toBe(0);
});

it("takes only the excess off available when the reversal is larger than that order's pending", () => {
  const b = at([credit("X", 9000, PAST), credit("Y", 3000, FUTURE), reversal("Y", 5000)]);
  expect(b.availableMinor).toBe(7000);
  expect(b.pendingReleaseMinor).toBe(0);
});

it("leaves another order's pending alone when the reversal hits a matured order", () => {
  const b = at([credit("X", 9000, PAST), reversal("X", 4000), credit("Y", 9000, FUTURE)]);
  expect(b.availableMinor).toBe(5000);
  expect(b.pendingReleaseMinor).toBe(9000);
});

// A row with no orderId cannot be attributed, so its debit is not netted against pending:
// it comes off available, the lower figure, rather than being paid for out of unreleased
// credit that may belong to a different order.
it("charges an unattributable debit to available, never to pending", () => {
  const b = at([
    { entryType: "sale_earning", direction: "credit", amountMinor: 9000, availableAt: FUTURE },
    { entryType: "sale_reversal", direction: "debit", amountMinor: 4000, availableAt: PAST },
  ]);
  expect(b.availableMinor).toBe(-4000);
  expect(b.pendingReleaseMinor).toBe(9000);
});
