// The order status filter on both lists: admin and seller.
//
// Row 45 of the merged audit: the admin list returns every order with
// isDeleted:false, which includes the two words a checkout writes before money
// arrives, while its filter accepted only Pending, Paid and Cancelled and refused
// anything else - so a row an operator could see could neither be selected nor
// hidden. The seller list had the same rows and dropped an unknown value without
// a word, answering with the unfiltered list.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: { get: jest.fn(), del: jest.fn(), set: jest.fn() } }));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => {
  const logger = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() };
  return { createLogger: () => logger };
});
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    shops: { findUnique: jest.fn() },
    // The shop-scope read: orders keyed two ways. Nothing string-keyed in these fixtures.
    orders: { findMany: jest.fn(), count: jest.fn(), aggregateRaw: jest.fn(async () => []) },
  },
}));

import prisma from "@packages/libs/prisma";
import { ORDER_STATUSES } from "@packages/utils/order-status";
import { getAdminOrders, getSellerOrders } from "../../apps/order-service/src/controllers/order/orders";

const db = prisma as any;

const makeRes = () => {
  const res: any = { statusCode: 0, body: undefined };
  res.status = jest.fn((code: number) => {
    res.statusCode = code;
    return res;
  });
  res.json = jest.fn((body: any) => {
    res.body = body;
    return res;
  });
  return res;
};

const admin = async (query: Record<string, string> = {}) => {
  const req: any = { role: "admin", query: { page: "1", limit: "20", ...query } };
  const res = makeRes();
  const next = jest.fn();
  await getAdminOrders(req, res, next);
  return { res, next };
};

const seller = async (query: Record<string, string> = {}) => {
  const req: any = { seller: { id: "seller-1" }, query: { page: "1", limit: "10", ...query } };
  const res = makeRes();
  const next = jest.fn();
  await getSellerOrders(req, res, next);
  return { res, next };
};

beforeEach(() => {
  jest.clearAllMocks();
  db.shops.findUnique.mockResolvedValue({ id: "shop-1" });
  db.orders.findMany.mockResolvedValue([]);
  db.orders.count.mockResolvedValue(0);
});

describe("the admin order search's id arm", () => {
  // The tables print the last six characters of the id, so the search has to
  // find an order from a prefix of it. The clause is an ObjectId range, not a
  // regex: padding the prefix with zeros is the low end, bumping its last digit
  // is the high end.
  it("finds an order from an eight-character prefix, as an id range", async () => {
    await admin({ q: "507f1f77" });

    const where = db.orders.findMany.mock.calls[0][0].where;
    expect(where.AND[0].OR[0]).toEqual({
      id: { gte: "507f1f770000000000000000", lt: "507f1f780000000000000000" },
    });
    // The count runs on the same where, or the total and the rows disagree.
    expect(db.orders.count.mock.calls[0][0].where).toEqual(where);
  });

  it("carries past a trailing f instead of building a range that misses", async () => {
    await admin({ q: "507f1f" });
    expect(db.orders.findMany.mock.calls[0][0].where.AND[0].OR[0]).toEqual({
      id: { gte: "507f1f000000000000000000", lt: "507f20000000000000000000" },
    });

    await admin({ q: "fffffe" });
    expect(db.orders.findMany.mock.calls[1][0].where.AND[0].OR[0]).toEqual({
      id: { gte: "fffffe000000000000000000", lt: "ffffff000000000000000000" },
    });

    // All f's has no end inside the id space, so the range is open at the top.
    await admin({ q: "ffffff" });
    expect(db.orders.findMany.mock.calls[2][0].where.AND[0].OR[0]).toEqual({
      id: { gte: "ffffff000000000000000000" },
    });
  });

  it("does not use the id arm for a five-character prefix or a non-hex term", async () => {
    await admin({ q: "507f1" });
    expect(db.orders.findMany.mock.calls[0][0].where.AND[0].OR).toHaveLength(3);

    await admin({ q: "zeyad1" });
    expect(db.orders.findMany.mock.calls[1][0].where.AND[0].OR).toHaveLength(3);

    await admin({ q: "507f1f77" });
    expect(db.orders.findMany.mock.calls[2][0].where.AND[0].OR).toHaveLength(4);
  });

  it("still matches a full id exactly, in either case", async () => {
    await admin({ q: "507F1F77BCF86BCD1A23DEAD" });
    expect(db.orders.findMany.mock.calls[0][0].where.AND[0].OR[0]).toEqual({
      id: "507f1f77bcf86bcd1a23dead",
    });
  });
});

describe("order status filters", () => {
  it("pins the words an order can hold, including the two a checkout writes before money arrives", () => {
    expect(ORDER_STATUSES).toEqual(["pending_payment", "Pending", "Paid", "Cancelled", "abandoned"]);
  });

  it.each(ORDER_STATUSES.map((status) => [status]))(
    "the admin list filters on %s",
    async (status) => {
      const { next } = await admin({ status });

      expect(next).not.toHaveBeenCalled();
      expect(db.orders.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ status }) }),
      );
    },
  );

  it.each(ORDER_STATUSES.map((status) => [status]))(
    "the seller list filters on %s",
    async (status) => {
      const { res, next } = await seller({ status });

      expect(next).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(200);
      expect(db.orders.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ status }) }),
      );
    },
  );

  it("refuses an unknown status on the admin list, naming the accepted words", async () => {
    const { next } = await admin({ status: "Processing" });

    expect(next).toHaveBeenCalledTimes(1);
    const error = next.mock.calls[0][0];
    expect(String(error?.message)).toContain('Unknown order status "Processing"');
    expect(String(error?.message)).toContain("pending_payment");
    expect(db.orders.findMany).not.toHaveBeenCalled();
  });

  it("refuses an unknown status on the seller list instead of returning the unfiltered list", async () => {
    const { res, next } = await seller({ status: "Processing" });

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(400);
    expect(res.body.message).toContain('Unknown order status "Processing"');
    expect(db.orders.findMany).not.toHaveBeenCalled();
  });

  it("applies no status clause for all on either list", async () => {
    await admin({ status: "all" });
    expect(db.orders.findMany.mock.calls[0][0].where).not.toHaveProperty("status");

    jest.clearAllMocks();
    db.shops.findUnique.mockResolvedValue({ id: "shop-1" });
    db.orders.findMany.mockResolvedValue([]);
    db.orders.count.mockResolvedValue(0);
    await seller({ status: "all" });
    expect(db.orders.findMany.mock.calls[0][0].where).not.toHaveProperty("status");
  });
});
