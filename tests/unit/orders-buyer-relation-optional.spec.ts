// Eight order reads selected the buyer relation, and the schema declared it required.
//
// MongoDB cannot enforce a required relation, so the declaration was a promise the database never
// made: a stamped order whose buyer row was absent made Prisma throw "Inconsistent query result:
// Field user is required to return data, got null instead", and GET
// /order/api/admin-reconciliation-queue answered 500 for every page - one instance of eight reads
// that trusted the declaration.
//
// The declaration is optional now, which is the honest shape, and a read that needs the buyer
// handles null instead of trusting a constraint that does not exist. What a read returns for a
// missing buyer is the null field, not a dropped row: dropping it would hide a paid order from the
// screen that has to decide about it. The queue's skip-and-count is a separate seatbelt.
//
// The first case is a schema assertion on purpose. The compiler could not be the instrument here:
// the select helpers return `Record<string, any>` and the mappers take `any`, so making the relation
// optional produced no type error at any of the reads. What did throw was Prisma, at the
// declaration, so the declaration is what this case pins.
import { readFileSync } from "fs";
import { join } from "path";

jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), del: jest.fn(), set: jest.fn(), eval: jest.fn() },
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    orders: { findMany: jest.fn(async () => []), count: jest.fn(async () => 0), aggregateRaw: jest.fn(async () => []) },
  },
}));
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  stripe: { webhooks: { constructEvent: jest.fn() }, charges: { retrieve: jest.fn() }, refunds: { list: jest.fn() } },
  logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
  completeOrders: jest.fn(),
  handlePaidOrderCannotComplete: jest.fn(),
  OutOfStockError: class OutOfStockError extends Error {},
  CouponCapReachedError: class CouponCapReachedError extends Error { couponCode = ""; orderId = ""; reason = "cap"; },
}));

import prisma from "@packages/libs/prisma";
import { getReconciliationQueue } from "../../apps/order-service/src/controllers/order";

const db = prisma as any;

const ordersModel = (): string => {
  const schema = readFileSync(join(__dirname, "../..", "prisma/schema.prisma"), "utf8");
  const start = schema.indexOf("model orders {");
  const end = schema.indexOf("\n}", start);
  return schema.slice(start, end);
};

describe("the buyer relation on an order", () => {
  it("is declared optional, because MongoDB cannot enforce a required one", () => {
    const block = ordersModel();
    expect(block).toMatch(/user\s+users\?\s+@relation\(fields: \[userId\], references: \[id\]\)/);
    // The id stays required: every order row carries one. What can be absent is the row it points
    // at, which is what the optional relation says.
    expect(block).toMatch(/userId\s+String\s+@db\.ObjectId/);
  });
});

describe("a queue row whose buyer row is absent", () => {
  it("skips that row, counts it, and renders the rest of the page", async () => {
    db.orders.findMany.mockResolvedValue([
      {
        id: "order-1",
        status: "Paid",
        total: 500,
        paymentMethod: "card",
        refundStatus: null,
        refundedMinor: 0,
        refundSettledMinor: 0,
        needsReconciliationAt: new Date("2026-12-10T10:00:00Z"),
        reconciliationReason: "provider_timeout",
        reconciliationKind: "capture",
        createdAt: new Date("2026-12-09T10:00:00Z"),
        // The row the database can hold and the declaration used to forbid.
        user: null,
        shop: { id: "shop-1", name: "Shop" },
      },
    ]);
    // A second row that can be worked, so the page has something to render: the defect was that one
    // unrenderable row failed the whole request, and the fix has to be visible as a page that still
    // arrives.
    db.orders.findMany.mockResolvedValue([
      ...(await db.orders.findMany()),
      {
        id: "order-2",
        status: "Paid",
        total: 900,
        paymentMethod: "card",
        refundStatus: null,
        refundedMinor: 0,
        refundSettledMinor: 0,
        needsReconciliationAt: new Date("2026-12-11T10:00:00Z"),
        reconciliationReason: "provider_timeout",
        reconciliationKind: "capture",
        createdAt: new Date("2026-12-10T10:00:00Z"),
        user: { id: "buyer-1", name: "Buyer" },
        shop: { id: "shop-1", name: "Shop" },
      },
    ]);
    db.orders.count.mockResolvedValue(2);

    const res: any = {};
    res.status = jest.fn().mockReturnValue(res);
    res.json = jest.fn().mockReturnValue(res);
    const next = jest.fn();

    await getReconciliationQueue({ query: {}, user: { id: "admin-1", role: "admin" } } as any, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    const body = res.json.mock.calls[0][0];
    // The page arrives, with the workable row and without the one nobody can act on.
    expect(body.orders.map((order: any) => order.id)).toEqual(["order-2"]);
    // And the skip is counted where the operator can see it, so the page does not look complete.
    expect(body.skipped).toBe(1);
    expect(body.skippedOrderIds).toEqual(["order-1"]);
    expect(body.total).toBe(2);
  });
});
