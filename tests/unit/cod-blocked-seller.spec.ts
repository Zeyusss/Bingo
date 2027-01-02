// Cash on delivery had no seller check at all: a blocked or deleted seller's
// products kept selling, and the 7-day auto-confirm paid them in full.
import { transactionView } from "../helpers/interactive-transaction-fixture";

jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), del: jest.fn(), set: jest.fn() },
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    order_events: { findMany: jest.fn(async () => []), findUnique: jest.fn().mockResolvedValue(null), create: jest.fn(async (args: any) => args?.data ?? {}) },
    $transaction: jest.fn(),
    orders: {
      // Both types the owner column holds: the reads under test ask the raw pipeline for
      // the string-keyed ids before they build the typed where.
      aggregateRaw: jest.fn(async () => []),
      findMany: jest.fn(),
      updateMany: jest.fn(),
      // The read-back that turns the claim into the event's seq. The row follows its own writes:
      // the writer refuses a reply that is not the number its own read computed, and this store
      // outlives every case in the file.
      findUnique: jest.fn(async (args: any) => ({
        stateVersion: orderVersions.get(String(args?.where?.id ?? "order")) ?? 1,
      })),
    },
    products: { updateMany: jest.fn() },
    // The give-back on the tracked path is one raw pipeline write on the product.
    $runCommandRaw: jest.fn(),
    stock_reservations: {
      count: jest.fn().mockResolvedValue(0),
      findUnique: jest.fn().mockResolvedValue(null),
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      create: jest.fn(),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    users: { findUnique: jest.fn() },
  },
}));
jest.mock("../../apps/order-service/src/utils/resolve-cart-pricing", () => ({
  revalidateSessionTotal: jest.fn().mockResolvedValue(undefined),
  resolveCartFromDb: jest.fn(),
  PriceChangedError: class PriceChangedError extends Error {},
}));
const completeOrders = jest.fn();
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  completeOrders: (...a: any[]) => completeOrders(...a),
  OutOfStockError: class OutOfStockError extends Error {},
  CouponCapReachedError: class CouponCapReachedError extends Error { couponCode = ""; orderId = ""; reason = "cap"; },
}));

import prisma from "@packages/libs/prisma";
// recordOrderEvent moves the projection and appends the event in one transaction.
(prisma as any).$transaction.mockImplementation(async (fn: any) => fn(transactionView(prisma)));
import redis from "@packages/libs/redis";
import { confirmCashOnDelivery } from "../../apps/order-service/src/controllers/order/checkout";
const { resetRawCommandDoubles } = require("../helpers/raw-command");


// The version the order's row moves to, kept per order: the row carries 1, so the write lands on
// 2, and a second write in the same case lands on the next number. Keyed by the order the command
// names, so two orders in one case do not share a number.
const orderVersions = new Map<string, number>();
const versionMove = (command: any) => {
  const orderId = command?.query?._id?.$oid ?? command?.query?._id ?? "order";
  const next = (orderVersions.get(String(orderId)) ?? 1) + 1;
  orderVersions.set(String(orderId), next);
  return { value: { stateVersion: next }, ok: 1 };
};

const db = prisma as any;
const cache = redis as any;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const orderWith = (seller: Record<string, boolean>) => ({
  id: "o1",
  total: 300,
  status: "pending_payment",
  items: [{ productId: "p1", quantity: 2 }],
  shop: { sellerId: "seller-1", sellers: seller },
});

const run = async () => {
  cache.get.mockResolvedValue(
    JSON.stringify({ userId: "user-1", shippingAddressId: "addr-1", cart: [] }),
  );
  const res = makeRes();
  const next = jest.fn();
  await confirmCashOnDelivery(
    { body: { sessionId: "session-1" }, user: { id: "user-1" } } as any,
    res,
    next,
  );
  return { res, next };
};

beforeEach(() => {
  resetRawCommandDoubles();
  orderVersions.clear();
  jest.clearAllMocks();
  db.orders.updateMany.mockResolvedValue({ count: 1 });
  db.products.updateMany.mockResolvedValue({ count: 1 });
  db.$runCommandRaw.mockImplementation(async (command: any) =>
    command.findAndModify
      ? versionMove(command)
      : command.update
        ? { n: 1, nModified: 1, ok: 1 }
        : { cursor: { firstBatch: [] } },
  );
  completeOrders.mockResolvedValue([{ id: "o1" }]);
  process.env.ENABLE_COD = "true";
});

describe("cash on delivery for a shop that delivers itself", () => {
  it("refuses when the platform has switched cash on delivery off, and writes nothing", async () => {
    // The operator's kill switch, and the arm that had no case: every other case here sets
    // `ENABLE_COD = "true"` precisely to get past this check, so deleting the guard or moving it below
    // the shop guard reddened nothing across the whole file. It wins today by statement order alone -
    // it is the first statement in the handler, ahead of the session read and the DB query.
    //
    // The shop is on the platform's own rates, so nothing else in the handler would have refused this
    // order: the 403 is the flag and nothing else. And the assertion is on what was NOT written as well
    // as on the refusal - a 403 after `completeOrders` would be a placed cash order with an error
    // printed over it, which is the shape a moved guard would produce.
    process.env.ENABLE_COD = "false";
    db.orders.findMany.mockResolvedValue([
      {
        ...orderWith({ isBlocked: false, isDeleted: false }),
        shop: { sellerId: "seller-1", shippingMode: "platform", sellers: { isBlocked: false, isDeleted: false } },
      },
    ]);

    const { res } = await run();

    expect(res.status).toHaveBeenCalledWith(403);
    expect(JSON.stringify(res.json.mock.calls[0]?.[0] ?? {})).toMatch(/not available/);
    expect(completeOrders).not.toHaveBeenCalled();
    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(db.products.updateMany).not.toHaveBeenCalled();
    // The flag answers before the session is even read, which is what "first statement" buys.
    expect(cache.get).not.toHaveBeenCalled();
  });

  it("refuses the order with a sentence the buyer can act on", async () => {
    // Bingo's money model is collecting the payment and paying the shop from the wallet; a shop's own
    // courier taking the cash leaves the commission as a debt nothing holds money against.
    db.orders.findMany.mockResolvedValue([
      {
        ...orderWith({ isBlocked: false, isDeleted: false }),
        shop: {
          sellerId: "seller-1",
          shippingMode: "own",
          sellers: { isBlocked: false, isDeleted: false },
        },
      },
    ]);

    const { res } = await run();

    expect(completeOrders).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(409);
    expect(JSON.stringify(res.json.mock.calls[0]?.[0] ?? {})).toMatch(/delivers its own orders/);
  });
});

describe("cash on delivery with a blocked or deleted seller", () => {
  it("refuses the order instead of placing it", async () => {
    db.orders.findMany.mockResolvedValue([orderWith({ isBlocked: true, isDeleted: false })]);

    const { res } = await run();

    expect(completeOrders).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(409);
  });

  it("cancels the pending orders and gives the stock back", async () => {
    db.orders.findMany.mockResolvedValue([orderWith({ isBlocked: false, isDeleted: true })]);
    // The session's hold is a row: that row is what a release gives back from, and the
    // quantity it carries is what goes back on the shelf.
    db.stock_reservations.count.mockResolvedValue(1);
    db.stock_reservations.findMany.mockResolvedValue([
      { id: "row-1", productId: "p1", quantity: 2 },
    ]);

    await run();

    expect(db.orders.updateMany).toHaveBeenCalledWith({
      where: { id: "o1", sessionId: "session-1", userId: "user-1", status: "pending_payment" },
      data: { status: "Cancelled", updatedAt: expect.any(Date),
        stateProjection: expect.anything(),
        lastEventAt: expect.any(Date),
      },
    });
    expect(db.stock_reservations.updateMany).toHaveBeenCalledWith({
      where: { id: "row-1", state: "held" },
      data: { state: "released" },
    });
    const giveBacks = db.$runCommandRaw.mock.calls
      .filter((call: any[]) => call[0]?.update === "products")
      .map((call: any[]) => call[0].updates[0]);
    expect(giveBacks).toHaveLength(1);
    expect(giveBacks[0].q._id.$oid).toBe("p1");
    expect(giveBacks[0].u[0].$set.stock.$add).toEqual(["$stock", 2]);
    expect(giveBacks[0].u[0].$set.reservedStock.$cond[2]).toEqual({ $subtract: ["$reservedStock", 2] });
  });

  it("places the order when the seller is fine", async () => {
    db.orders.findMany.mockResolvedValue([orderWith({ isBlocked: false, isDeleted: false })]);

    const { res } = await run();

    expect(completeOrders).toHaveBeenCalledTimes(1);
    expect(res.status).toHaveBeenCalledWith(201);
  });
});
