// `order_cases.orderId` holds an ObjectId on some rows and a plain string on others - six such rows
// on five buyer orders, measured in the store. `fetchRefundedLineDeductions` read the cases by a
// typed `{ orderId: { in: orderIds } }`, so a string-keyed case was invisible, its decision events
// dropped out of the read that follows, and the seller's per-product refunded figure under-deducted
// on exactly those orders.
//
// This case is that row. Revert the site to the typed read and it reds: the mock has no
// `order_cases.findMany`, so a typed read finds nothing and the deduction disappears.
jest.mock("@packages/libs/prisma", () => {
  const prisma: any = {
    payment_drifts: { findMany: jest.fn(async () => []) },
    orders: { findMany: jest.fn() },
    order_items: { findMany: jest.fn() },
    order_cases: { aggregateRaw: jest.fn() },
    case_events: { findMany: jest.fn() },
  };
  return { __esModule: true, default: prisma };
});

import prisma from "@packages/libs/prisma";
import { fetchRefundedLineDeductions } from "../../apps/order-service/src/utils/product-line-totals";

const db = prisma as any;

beforeEach(() => {
  jest.clearAllMocks();
  db.orders.findMany.mockResolvedValue([
    { id: "5f0000000000000000000001", total: 100, refundedMinor: 2000, refundSettledMinor: 2000, refundStatus: "partly_refunded", refundUnattributedAt: null },
  ]);
  db.order_items.findMany.mockResolvedValue([
    { id: "line-1", orderId: "5f0000000000000000000001", productId: "p1", quantity: 1, price: 100 },
  ]);
  // The row's own shape: the id in `$oid` form because the raw path returns it that way, and the
  // orderId as the plain string a typed filter cannot match.
  db.order_cases.aggregateRaw.mockResolvedValue([{ _id: { $oid: "case-1" }, orderId: "5f0000000000000000000001" }]);
  db.case_events.findMany.mockResolvedValue([
    { caseId: "case-1", amountMinor: 2000, metadata: { lines: [{ lineId: "line-1", productId: "p1", amountMinor: 2000 }] } },
  ]);
});

describe("a case whose orderId is a plain string", () => {
  it("still takes its decision off the product's deduction", async () => {
    const deductions = await fetchRefundedLineDeductions("shop-1");

    expect(db.order_cases.aggregateRaw).toHaveBeenCalledTimes(1);
    expect(db.order_cases.aggregateRaw.mock.calls[0][0].pipeline[0]).toEqual({
      $match: { orderId: { $in: [{ $oid: "5f0000000000000000000001" }, "5f0000000000000000000001"] } },
    });
    expect(db.case_events.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ caseId: { in: ["case-1"] } }) }),
    );
    expect(deductions.get("p1")).toBe(20);
  });
});
