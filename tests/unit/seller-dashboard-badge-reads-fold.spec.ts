// The seller's dashboard badge and the seller's orders list, on one order, must not disagree.
//
// The badge printed `order.status`. On a row whose column is behind the log - the case the
// row that filed this defect measured, column `Paid` with a log ending `cancelled:admin` - the
// dashboard said "Paid" while the orders list one click away said "Cancelled", about the same
// order, to the same person. The fix is not a comparison between the two readings: the badge
// reads the fold, which is the one place the status is decided, and it does not consult the
// column at all.
//
// That last part is what the second case below is for. The fold comes back with no answer for a
// row whose history cannot be read - and those rows are exactly the ones that are already
// broken - so a fallback to the column there would restore the defect in the rows it matters
// most on, and would render a guess in the same shape as a row that was read. So the two cases
// assert different words, not merely "not the column".
jest.mock("@packages/libs/prisma", () => {
  const db: any = {
    shops: { findUnique: jest.fn(async () => ({ id: "shop-1" })) },
    orders: { findMany: jest.fn(async () => []) },
    order_events: { findMany: jest.fn(async () => []) },
    order_cases: { findMany: jest.fn(async () => []) },
    ledger_entries: { findMany: jest.fn(async () => []) },
  };
  return { __esModule: true, default: db };
});

import prisma from "@packages/libs/prisma";
import { fetchShopRecentOrders } from "apps/seller-service/src/utils/dashboardData";
import { ORDER_HEADLINE_UNAVAILABLE } from "@packages/utils/order-headline";
import { projectOrderState } from "@packages/utils/order-state";

const db = prisma as any;

const placed = {
  orderId: "ord-1",
  seq: 1,
  kind: "order_placed",
  actorType: "buyer",
  at: new Date("2026-12-01T10:00:00Z"),
  data: { paymentTerms: "prepaid" },
};

const cancelledByAdmin = {
  orderId: "ord-1",
  seq: 3,
  kind: "cancelled",
  actorType: "admin",
  at: new Date("2026-12-02T10:00:00Z"),
  data: { cause: "session_replaced", refunded: false },
};

// The row the defect was measured on: the column never moved, the log did.
const orderRow = (over: Record<string, any> = {}) => ({
  id: "ord-1",
  status: "Paid",
  deliveryStatus: null,
  paymentMethod: "Credit Card",
  total: 500,
  refundStatus: null,
  refundSettledMinor: null,
  refundProviderRefusedAt: null,
  needsReconciliationAt: null,
  fundsFrozenAt: null,
  openCaseId: null,
  chargebackLostAt: null,
  chargebackLostMinor: null,
  stateProjection: null,
  stateVersion: 3,
  createdAt: new Date("2026-12-01T10:00:00Z"),
  user: { name: "Buyer" },
  items: [{ productId: "product-1", quantity: 1, price: 500 }],
  ...over,
});

const recentOnce = async (row: any, events: any[] = []) => {
  db.orders.findMany.mockResolvedValue([row]);
  db.order_events.findMany.mockResolvedValue(events);
  db.order_cases.findMany.mockResolvedValue([]);
  db.ledger_entries.findMany.mockResolvedValue([]);
  const rows = await fetchShopRecentOrders("seller-1");
  return rows[0];
};

beforeEach(() => {
  jest.clearAllMocks();
});

it("prints the log's word on a row whose column still says Paid", async () => {
  const row = await recentOnce(orderRow(), [placed, cancelledByAdmin]);

  // The column is untouched in the response - it stays the sort key and the filter
  // vocabulary - and the badge does not read it.
  expect(row.status).toBe("Paid");
  // The mutation that decides this case: put the column's word here instead of the fold's and
  // it fails, because the fold is what answers. `statusLabel` is what the chip prints.
  expect(row.statusLabel).toBe("Cancelled");
  expect(row.orderHeadline.label).toBe("Cancelled");
  expect(row.statusLabel).not.toBe(row.status);
});

it("prints the headline's own word on a row with no readable state but a real headline", async () => {
  // The live dashboard's ordinary rows: no usable projection, so `state` is null, and the fold
  // still has something to say because the row's refund facts say it. Gating the chip's word on
  // `state` put `Unknown` on all five of those rows while the payload beside it carried "Refund by
  // hand" and "Refund issued" - this case is what that looked like from the service.
  const row = await recentOnce(
    orderRow({ stateProjection: null, stateVersion: 0, refundStatus: "manual_pending" }),
    [],
  );

  expect(row.orderHeadline.label).not.toBe(ORDER_HEADLINE_UNAVAILABLE.label);
  expect(row.statusLabel).toBe(row.orderHeadline.label);
  expect(row.statusLabel).not.toBe("Unknown");
  // Still not the column, even on this row.
  expect(row.statusLabel).not.toBe(row.status);
});

it("does not fall back to the column when the fold cannot read the log", async () => {
  const read = await recentOnce(
    orderRow({ stateProjection: null, stateVersion: 0, deliveryStatus: null }),
    [],
  );
  const cancelledRow = await recentOnce(orderRow(), [placed, cancelledByAdmin]);

  // Nothing to fold and no record step either, so the chip says `Unknown`. The literal, not
  // "not Paid": "not Paid" would pass on the empty string.
  expect(read.statusLabel).toBe("Unknown");
  // The payload's own headline still carries the pair, sentence and all, for the surfaces that
  // have room for it - the chip is the only thing that takes the one-word form.
  expect(read.orderHeadline.label).toBe(ORDER_HEADLINE_UNAVAILABLE.label);
  // And the two rows do not render the same: an unread log is not a cancellation.
  expect(read.statusLabel).not.toBe(cancelledRow.statusLabel);
});

it("answers from a current projection without reading the log", async () => {
  const settled = {
    orderId: "ord-1",
    seq: 2,
    kind: "payment_settled",
    actorType: "system",
    at: new Date("2026-12-01T10:05:00Z"),
    data: {},
  };
  const projection = projectOrderState(projectOrderState(null, placed, 1), settled, 2);
  const row = await recentOnce(orderRow({ stateProjection: projection, stateVersion: projection.version }), []);

  // The list's own rule, kept: a projection stamped at the row's version already answers, so the
  // widget does not pay for a log read on every row it draws.
  expect(db.order_events.findMany).not.toHaveBeenCalled();
  // And it is a live fold, not the record-step fallback that speaks for a row with no history.
  expect(row.orderHeadline.label).toBeTruthy();
  expect(row.orderHeadline.recordStep).toBeUndefined();
});
