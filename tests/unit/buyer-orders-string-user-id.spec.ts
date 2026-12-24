// Row todo-01M9T9E9PJ4R7065EWQZCES6B8. `orders.userId` is declared `String @db.ObjectId`, so a
// typed filter coerces the caller's hex id to an ObjectId and a row written with it as a plain
// string can never match. Driven through the public gateway at f9f58c1d, a buyer with four orders
// saw "3 Total Orders" and a list of three: the counter is the list's own length, so one miss took
// both and neither agreed with the database.
//
// These pin the shape the fix has to keep: the anomalous ids are found by a raw read on the
// column, both arms go into the one typed query that already sorts, pages and counts, and a read
// that cannot answer fails instead of answering "no rows".
jest.mock("stripe", () => ({
  __esModule: true,
  default: class Stripe {
    constructor() {}
  },
}));

jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), set: jest.fn(), del: jest.fn() },
}));

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    orders: { findMany: jest.fn(), aggregateRaw: jest.fn(async () => []) },
    order_events: { findMany: jest.fn(async () => []) },
    order_cases: { findMany: jest.fn(async () => []), aggregateRaw: jest.fn(async () => []) },
    ledger_entries: { findMany: jest.fn(async () => []) },
    products: { findMany: jest.fn(async () => []) },
  },
}));

jest.mock("@packages/error-handler", () => ({
  NotFoundError: class NotFoundError extends Error {},
  ValidationError: class ValidationError extends Error {},
  AuthError: class AuthError extends Error {},
}));

import prisma from "@packages/libs/prisma";
import { getUserOrders } from "../../apps/order-service/src/controllers/order/orders";
import {
  stringKeyedOrderIdsFor,
  withBothTypeScope,
} from "../../packages/utils/shop-scoped-orders";

const db = prisma as any;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const order = (id: string) => ({
  id,
  userId: "buyer-1",
  status: "Paid",
  total: 100,
  createdAt: new Date("2026-12-01T10:00:00Z"),
  stateProjection: null,
  stateVersion: 0,
});

beforeEach(() => {
  jest.clearAllMocks();
  db.orders.aggregateRaw.mockResolvedValue([]);
  db.orders.findMany.mockResolvedValue([]);
});

describe("the both-types read for an owner column", () => {
  it("matches the column by name in a raw pipeline and answers the rows' own ids", async () => {
    db.orders.aggregateRaw.mockResolvedValue([{ _id: { $oid: "order-str" } }, { _id: "order-plain" }]);

    const ids = await stringKeyedOrderIdsFor(prisma as any, "userId", "buyer-1");

    expect(db.orders.aggregateRaw).toHaveBeenCalledWith({
      pipeline: [{ $match: { userId: "buyer-1" } }, { $project: { _id: 1 } }],
    });
    // Both Extended-JSON forms decode to the same string, so a caller never has to know which one
    // the row was stored with.
    expect(ids).toEqual(["order-str", "order-plain"]);
  });

  it("translates the batch form to the database's own spelling", async () => {
    await stringKeyedOrderIdsFor(prisma as any, "userId", { in: ["buyer-1", "buyer-2"] });

    // `{ in: [...] }` in a `$match` is a field literally named `in`, which answers no rows and
    // reads exactly like an anomaly set that happens to be empty.
    expect(db.orders.aggregateRaw).toHaveBeenCalledWith({
      pipeline: [{ $match: { userId: { $in: ["buyer-1", "buyer-2"] } } }, { $project: { _id: 1 } }],
    });
  });

  it("fails rather than answering no rows when the reply is not a list", async () => {
    db.orders.aggregateRaw.mockResolvedValue({ ok: 1 } as any);

    await expect(stringKeyedOrderIdsFor(prisma as any, "userId", "buyer-1")).rejects.toThrow(
      /not a list of rows/,
    );
  });

  it("puts both arms in AND and leaves a top-level OR of the caller's own alone", () => {
    const where = withBothTypeScope({ status: "pending_payment", OR: [{ a: 1 }] }, "userId", "buyer-1", [
      "order-str",
    ]);

    // The OR the caller built still decides its own question; a second top-level OR would have
    // replaced it.
    expect(where).toEqual({
      status: "pending_payment",
      OR: [{ a: 1 }],
      AND: [{ OR: [{ userId: "buyer-1" }, { id: { in: ["order-str"] } }] }],
    });
  });

  it("scopes by the column alone when the shop has no anomaly", () => {
    expect(withBothTypeScope({ isDeleted: false }, "userId", "buyer-1", [])).toEqual({
      isDeleted: false,
      AND: [{ userId: "buyer-1" }],
    });
  });
});

describe("the buyer's own order list", () => {
  it("returns the order whose userId is stored as a string, in the same single query", async () => {
    db.orders.aggregateRaw.mockResolvedValue([{ _id: { $oid: "order-str" } }]);
    db.orders.findMany.mockResolvedValue([order("order-obj"), order("order-str")]);

    const res = makeRes();
    await getUserOrders({ user: { id: "buyer-1" }, query: {} } as any, res, jest.fn());

    expect(res.status).toHaveBeenCalledWith(200);
    const body = res.json.mock.calls[0][0];
    // The row the buyer could not see, and the row they could, from one read.
    expect(body.orders.map((row: any) => row.id)).toEqual(["order-obj", "order-str"]);

    // One query, not two lists stitched together: the sort, the page and the count are the
    // query's own, and the anomalous id is named inside the scope it already had.
    expect(db.orders.findMany).toHaveBeenCalledTimes(1);
    expect(db.orders.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          isDeleted: false,
          AND: [{ OR: [{ userId: "buyer-1" }, { id: { in: ["order-str"] } }] }],
        },
      }),
    );
  });

  it("still asks the column the buyer's own id, and keeps soft-deleted rows out", async () => {
    const res = makeRes();
    await getUserOrders({ user: { id: "buyer-1" }, query: {} } as any, res, jest.fn());

    expect(db.orders.aggregateRaw).toHaveBeenCalledWith({
      pipeline: [{ $match: { userId: "buyer-1" } }, { $project: { _id: 1 } }],
    });
    expect(db.orders.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { isDeleted: false, AND: [{ userId: "buyer-1" }] } }),
    );
  });

  it("does not answer a list when the anomaly read cannot run", async () => {
    db.orders.aggregateRaw.mockResolvedValue({ ok: 1 } as any);
    const next = jest.fn();
    const res = makeRes();

    await getUserOrders({ user: { id: "buyer-1" }, query: {} } as any, res, next);

    // A list built on a read that failed would say "you have no such order", which is the sentence
    // this row exists because of. The handler hands the failure on instead.
    expect(res.status).not.toHaveBeenCalledWith(200);
    expect(next).toHaveBeenCalled();
  });
});
