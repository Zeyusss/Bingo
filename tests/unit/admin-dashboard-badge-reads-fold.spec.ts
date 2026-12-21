// The admin dashboard's recent-orders badge and the admin orders list, on one order, must not
// disagree.
//
// The badge printed `order.status` - the same read the seller's badge had before #2258, on the
// same kind of widget with the same limit. On a row whose column is behind the log (column `Paid`,
// log ending `cancelled:admin`) the dashboard said "Paid" while the orders list a click away said
// "Cancelled", about the same order. The fix is not a comparison between the two readings: the
// badge reads the fold, the one place the status is decided, and the column is not consulted - not
// as a fallback either, because a fallback would restore the defect in exactly the rows that are
// already broken.
//
// The reader is the same module the seller widget and both lists use
// (@packages/utils/order-headline-for-order), so this is the third reader of one answer rather than
// a second answer beside it.
// The controller module builds a Stripe client and a mail transport at import time; neither is
// part of this read.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("node-cron", () => ({
  __esModule: true,
  default: { schedule: jest.fn(() => ({ stop: jest.fn(), start: jest.fn() })) },
}));
jest.mock("@packages/libs/prisma", () => {
  const db: any = {
    orders: { findMany: jest.fn(async () => []) },
    order_events: { findMany: jest.fn(async () => []) },
    order_cases: { findMany: jest.fn(async () => []), aggregateRaw: jest.fn(async () => []) },
    ledger_entries: { findMany: jest.fn(async () => []) },
    products: { findMany: jest.fn(async () => []) },
  };
  return { __esModule: true, default: db };
});

import prisma from "@packages/libs/prisma";
import { getRecentOrders } from "../../apps/order-service/src/controllers/order/orders";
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
  user: { name: "Buyer", email: "buyer@example.com" },
  items: [{ productId: "product-1", quantity: 1, price: 500 }],
  ...over,
});

const recentOnce = async (row: any, events: any[] = []) => {
  // Projected the way Prisma projects: a column the handler does not select is not on the row it
  // gets back. A double that hands back every column whatever the select says cannot fail when the
  // select loses one, which is exactly how a narrow select survives its own fix.
  const projected = async (args: any) => {
    const select = args?.select ?? {};
    return [Object.fromEntries(Object.keys(select).map((key) => [key, row[key]]))];
  };
  db.orders.findMany.mockImplementation(projected);
  db.order_events.findMany.mockResolvedValue(events);
  db.order_cases.aggregateRaw.mockResolvedValue([]);
  db.ledger_entries.findMany.mockResolvedValue([]);
  db.products.findMany.mockResolvedValue([]);
  const res: any = { json: jest.fn(), status: jest.fn(() => res) };
  const next = jest.fn();
  await getRecentOrders({} as any, res, next);
  if (next.mock.calls.length) {
    throw new Error(`handler failed: ${next.mock.calls[0][0]?.message ?? next.mock.calls[0][0]}`);
  }
  return res.json.mock.calls[0][0].orders[0];
};

beforeEach(() => {
  jest.clearAllMocks();
});

it("prints the log's word on a row whose column still says Paid", async () => {
  const row = await recentOnce(orderRow(), [placed, cancelledByAdmin]);

  // The column is untouched in the response - it stays the sort key and the filter vocabulary -
  // and the badge does not read it.
  expect(row.status).toBe("Paid");
  // The mutation that decides this case: put the column's word in `statusLabel` and it fails.
  expect(row.statusLabel).toBe("Cancelled");
  expect(row.orderHeadline.label).toBe("Cancelled");
  expect(row.statusLabel).not.toBe(row.status);
});

it("prints the headline's own word on a row with no readable state but a real headline", async () => {
  const row = await recentOnce(
    orderRow({ stateProjection: null, stateVersion: 0, refundStatus: "manual_pending" }),
    [],
  );

  expect(row.orderHeadline.label).not.toBe(ORDER_HEADLINE_UNAVAILABLE.label);
  expect(row.statusLabel).toBe(row.orderHeadline.label);
  expect(row.statusLabel).not.toBe("Unknown");
  expect(row.statusLabel).not.toBe(row.status);
});

it("prints the refund word on an order refunded by figure with no refund status", async () => {
  // The shape the first cut got wrong: a case refund writes the figure and leaves the status
  // alone, and with the figure not selected the fold answered no label at all - so the chip would
  // have printed `Unknown` on a refunded order, which is not better than the `Paid` it replaced.
  const row = await recentOnce(
    orderRow({ refundStatus: null, refundSettledMinor: 100_00 }),
    [placed, { ...placed, seq: 2, kind: "payment_settled", actorType: "system", at: new Date("2026-12-01T10:05:00Z"), data: {} }],
  );

  expect(row.statusLabel).toBe("Partially refunded");
  expect(row.statusLabel).not.toBe("Unknown");
  expect(row.statusLabel).not.toBe(row.status);
  // The pair, not only the word: the label AND its figure are producible only from the settled
  // figure, so a page that reads `refundStatus` and falls back to `Unknown` cannot satisfy this,
  // and neither can one that hard-codes a refund word. `refundProviderRefusedAt` feeds only the
  // failed branch, which is not this row's shape.
  expect(row.orderHeadline.label).toBe("Partially refunded");
  expect(row.orderHeadline.sentence).toContain("100.00 EGP of 500.00 EGP has been refunded.");
});

it("does not fall back to the column when the fold cannot read the log", async () => {
  const read = await recentOnce(orderRow({ stateProjection: null, stateVersion: 0 }), []);

  // The literal, not "not Paid": "not Paid" would pass on the empty string.
  expect(read.statusLabel).toBe("Unknown");
  // The payload's headline still carries the pair, sentence and all, for the surfaces with room.
  expect(read.orderHeadline.label).toBe(ORDER_HEADLINE_UNAVAILABLE.label);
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

  expect(db.order_events.findMany).not.toHaveBeenCalled();
  expect(row.orderHeadline.label).toBeTruthy();
});
