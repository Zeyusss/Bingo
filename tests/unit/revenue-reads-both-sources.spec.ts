// The revenue figure reads both halves, and the admin responses still carry neither.
//
// `netRevenueOf` prices the columns, which is right: they are what record a movement. What it cannot
// see is the other direction - a row whose log says the refund happened while no column carries a
// figure, because the status-only writers move the status and the log and never write the money
// columns. On that row the fold knows and the columns are silent, and pricing it at the whole total
// reports revenue for money that went back.
//
// Two things are held here, and they are different claims:
//   1. the figure, with the old answer beside the new one on the divergent row, and the property that
//      the reconciliation can only ever lower a figure;
//   2. the absence of the snapshot in the admin responses. `userDetailSelect()` is both the query and
//      the view `pickUserDetail` projects through, so the snapshot was widened at the query site and
//      NOT in that function - and this asserts the difference rather than trusting the comment.
import { netRevenueOf, revenueOf } from "../../packages/utils/order-status";
import { pickUserDetail, sellerDetailSelect, userDetailSelect } from "../../packages/libs/user-view";

// The divergent row the live stack measured: the log says the refund happened, the columns carry no
// figure for it. 500.00 order, nothing on the money columns.
const divergent = {
  total: 500,
  refundedMinor: 0,
  refundSettledMinor: 0,
  refundStatus: null,
  refundUnattributedAt: null,
};

describe("the revenue figure, when the fold and the columns disagree", () => {
  it("prices the divergent row at zero, where the columns alone priced it at the whole order", () => {
    // Side by side on purpose: the old figure first, so a change that stopped pricing from the
    // columns at all would fail here rather than pass by agreeing with itself.
    expect(netRevenueOf(divergent)).toBe(500);
    expect(revenueOf(divergent, "refunded")).toBe(0);
    expect(revenueOf(divergent, "partly_refunded")).toBe(0);
  });

  it("leaves the figure alone when a column prices the refund", () => {
    // The columns carry the movement, so they decide - and `netRevenueOf` already subtracted it.
    const priced = { ...divergent, refundSettledMinor: 12_000 };
    expect(revenueOf(priced, "refunded")).toBe(netRevenueOf(priced));
    expect(revenueOf(priced, "partly_refunded")).toBe(netRevenueOf(priced));
  });

  it("cannot raise a figure, whatever the fold says", () => {
    // The property, not a case: every fold state, against the column answer, and the reconciled
    // figure is never above it. A rule that could raise one would let a fold overstate a refund.
    const rows = [
      divergent,
      { ...divergent, refundSettledMinor: 12_000 },
      { ...divergent, refundedMinor: 50_000 },
      { ...divergent, refundStatus: "refunded", refundedMinor: 50_000 },
    ];
    const states = ["unpaid", "paid", "refunded", "partly_refunded", "refund_pending", "refund_unverified", null, undefined];
    for (const row of rows) {
      for (const state of states) {
        expect(revenueOf(row, state)).toBeLessThanOrEqual(netRevenueOf(row));
      }
    }
  });

  it("falls back to the columns when there is no fold to read", () => {
    // A row with no snapshot, a stale one, or one this build cannot read answers null from
    // `moneyStateOfStoredRow`, and every reader then prices exactly as it did before.
    expect(revenueOf(divergent, null)).toBe(500);
    expect(revenueOf(divergent, undefined)).toBe(500);
  });
});

describe("the snapshot is read by the query and dropped by the response", () => {
  it("keeps the snapshot out of the view the picker projects through", () => {
    // The boundary, asserted rather than described: `userDetailSelect()` is both the query shape
    // and the picker's view, so the snapshot must not be in it. It is widened at the query site in
    // the controller instead, and the picker drops what the query read.
    const ordersView = userDetailSelect().orders.select as Record<string, unknown>;
    expect(ordersView.stateProjection).toBeUndefined();
    expect(ordersView.stateVersion).toBeUndefined();
  });

  it("drops the snapshot from the user-detail response even when the row carries it", () => {
    const user = {
      id: "user-1",
      name: "Ada",
      orders: [
        { id: "order-1", total: 500, status: "Paid", createdAt: new Date(), stateProjection: { moneyState: "refunded" }, stateVersion: 3 },
      ],
    };
    const picked = pickUserDetail(user);
    const order = picked.orders[0];
    expect(order.stateProjection).toBeUndefined();
    expect(order.stateVersion).toBeUndefined();
    expect(order.id).toBe("order-1");
  });

  it("asks the seller query for the snapshot, because its orders never reach the response", () => {
    // The seller detail select IS the query - the response view is a different object and does not
    // carry the shop's orders at all - so widening it here cannot put anything on the wire.
    const orders = sellerDetailSelect().shop.select.orders.select as Record<string, unknown>;
    expect(orders.stateProjection).toBe(true);
    expect(orders.stateVersion).toBe(true);
  });
});
