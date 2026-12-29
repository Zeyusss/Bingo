// An order refunded past its value, on the shape the refund-column cap produces: 800.00 order, 900.00
// settled, the column capped at the total.
//
// `netRevenueOf`'s `refunded` arm priced the column, and the cap made that figure stop short of the
// money that went back - so the order read as keeping nothing when the shop had given back 100.00 it
// never took. The fold's settled sum is the money that moved, and it is one field away from the
// readers that already hold the row's snapshot.
//
// The fallback is pinned here rather than assumed: a row with no fold in hand still prices from the
// column, because that is what every column-only aggregate and the ledger's own selects do.
import { netRevenueOf } from "@packages/utils/order-status";
import { orderMoneyOf } from "@packages/utils/order-money";
import { settledRefundOfStoredRow } from "@packages/utils/order-state";

const snapshot = (fields: Record<string, unknown>, version = 3) => ({
  status: "Paid",
  deliveryStatus: null,
  moneyState: "refunded",
  paymentTerms: null,
  refundedMinor: 90_000,
  refundedMinorSource: "events",
  committedMinor: null,
  problemOpen: false,
  problemResolved: false,
  caseOpen: false,
  wasDelivered: false,
  wasCancelled: false,
  unattributedAt: null,
  unknownKinds: [],
  version,
  ...fields,
});

// 800.00 charged, 900.00 refunded: the column stopped at 800.00 because the cap bounds it at the
// order's total, and the log kept the 900.00 that moved.
const order = {
  total: 800,
  refundedMinor: 80_000,
  refundSettledMinor: 90_000,
  refundStatus: "refunded",
  refundUnattributedAt: null,
  // A waived commission, marked, so the earning is the revenue less nothing.
  platformFeeMinor: 0,
  platformFeeRecordedAt: new Date("2026-12-01T00:00:00Z"),
};

describe("an order refunded past its total", () => {
  it("prices the money that went back, not the column the cap stopped", () => {
    // The fold's figure is the sum of `refund_settled` amounts: 900.00 left an 800.00 order, so the
    // order kept -100.00. Reading the capped column answers 0.00, which says the shop kept the money
    // it gave back.
    expect(netRevenueOf(order, 90_000)).toBe(-100);
    expect(netRevenueOf(order)).toBe(0);
  });

  it("carries that figure into the seller's earning when the row's snapshot is in hand", () => {
    const withFold = { ...order, stateProjection: snapshot({}), stateVersion: 3 };
    expect(settledRefundOfStoredRow(withFold)).toBe(90_000);
    const money = orderMoneyOf(withFold);
    expect(money.netRevenue).toBe(-100);
    // The earning is the same figure: a negative one, and not null - null is "this order cannot be
    // priced", which is a different statement and the one a zero would have made it say.
    expect(money.sellerEarning).toBe(-100);
  });

  it("prices from the column when there is no fold in hand, which is the fallback rather than a guess", () => {
    // No snapshot: the column is all there is, and this is exactly the answer every column-only
    // aggregate and the ledger's own selects get. It under-reports by the excess and that limit is
    // named in the body rather than encoded here.
    const columnOnly = { ...order };
    expect(settledRefundOfStoredRow(columnOnly)).toBeNull();
    const money = orderMoneyOf(columnOnly);
    expect(money.netRevenue).toBe(0);
    expect(money.sellerEarning).toBe(0);
  });

  it("prices from the column when the fold sits below it, which is the shape the marker paragraph names", () => {
    // 500.00 on the column and 200.00 in the log: a partial refund settled and appended its event,
    // and a status-only writer - the refund job, the webhook's promotion, a hand refund - then moved
    // the status and the committed figure without appending one. That is the shape
    // `netRevenueOf`'s own paragraph says the marker-first read must not price as partly kept, and it
    // is why the fold is read as a floor rather than in place of the column: taking 200.00 here would
    // report 600.00 kept on an order the row says had 500.00 given back.
    const columnAhead = { ...order, refundedMinor: 50_000 };
    expect(netRevenueOf(columnAhead, 20_000)).toBe(300);
    // And with no fold in hand it is the same answer, which is the fallback rather than a coincidence.
    expect(netRevenueOf(columnAhead)).toBe(300);
    // The capped shape still goes the other way, because there the fold is the larger figure.
    expect(netRevenueOf(order, 90_000)).toBe(-100);
  });

  it("does not take the column's figure for the fold's settled sum", () => {
    // A snapshot whose refund figure came from the column carries the COMMITMENT under the settled
    // name. Reading it as settled would price the capped column and call it the log's answer.
    const fromColumn = { ...order, stateProjection: snapshot({ refundedMinorSource: "column" }), stateVersion: 3 };
    expect(settledRefundOfStoredRow(fromColumn)).toBeNull();
    expect(orderMoneyOf(fromColumn).netRevenue).toBe(0);
  });
});
