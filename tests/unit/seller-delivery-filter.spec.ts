// The seller order list's delivery filter.
//
// Row 46 of the merged audit: the filter accepted "Processing", which no order
// has ever held, and silently dropped "Ordered" and "Cancelled", so choosing one
// of them returned the unfiltered list - a wrong answer that looks like a right
// one. These tests pin the accepted set to the words an order can hold, pin that
// an unknown word is refused instead of ignored, and pin that "Ordered" also
// finds the orders whose deliveryStatus was never written, which is what absent
// means everywhere else in the product.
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
import { DELIVERY_STATUSES } from "@packages/utils/delivery-status";
import { getSellerOrders } from "../../apps/order-service/src/controllers/order/orders";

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

const call = async (query: Record<string, string> = {}) => {
  const req: any = { seller: { id: "seller-1" }, query: { page: "1", limit: "10", ...query } };
  const res = makeRes();
  const next = jest.fn();
  await getSellerOrders(req, res, next);
  // The last call, not the first: one test asks several filters in a row.
  return { res, next, where: db.orders.findMany.mock.calls.at(-1)?.[0]?.where };
};

// Evaluates a where against a row the way Mongo does for the clauses these
// filters build: AND every clause, OR any clause, a null matches null or absent,
// isSet:false matches absent, and anything else is equality. A mocked client can
// never prove what a filter means; this can.
const matchesValue = (value: any, actual: any): boolean => {
  // A bare null matches an explicit null and nothing else. Prisma 6 is what runs
  // this query, and unset.ts's header records that `{ field: null }` matches
  // nothing for a row written without the field - which is why the absent arm
  // exists and why this matcher must not quietly do its job for it.
  if (value === null) return actual === null;
  if (value && typeof value === "object") {
    if ("isSet" in value) {
      const absent = actual === undefined;
      return (value.isSet === false) === absent;
    }
    if ("contains" in value) {
      if (typeof actual !== "string") return false;
      const needle = String(value.contains);
      return value.mode === "insensitive"
        ? actual.toLowerCase().includes(needle.toLowerCase())
        : actual.includes(needle);
    }
    if (actual === null || typeof actual !== "object") return false;
    return matches(value, actual);
  }
  return actual === value;
};

const matches = (where: any, row: Record<string, any>): boolean => {
  for (const [key, value] of Object.entries(where)) {
    if (key === "AND") {
      if (!(value as any[]).every((clause) => matches(clause, row))) return false;
      continue;
    }
    if (key === "OR") {
      if (!(value as any[]).some((clause) => matches(clause, row))) return false;
      continue;
    }
    if (!matchesValue(value, row[key])) return false;
  }
  return true;
};

beforeEach(() => {
  jest.clearAllMocks();
  db.shops.findUnique.mockResolvedValue({ id: "shop-1" });
  db.orders.findMany.mockResolvedValue([]);
  db.orders.count.mockResolvedValue(0);
});

describe("getSellerOrders delivery filter", () => {
  it("offers exactly the delivery words an order can hold, and never Processing", () => {
    expect(DELIVERY_STATUSES).toEqual([
      "Ordered",
      "Packed",
      "Shipped",
      "Out for Delivery",
      "Delivered",
      "Cancelled",
    ]);
    expect(DELIVERY_STATUSES).not.toContain("Processing");
  });

  it.each(DELIVERY_STATUSES.map((status) => [status]))(
    "filters on %s, the way the screen offers it",
    async (status) => {
      const { res, next, where } = await call({ deliveryStatus: status });

      expect(next).not.toHaveBeenCalled();
      expect(res.statusCode).toBe(200);
      if (status === "Ordered") {
        // Ordered carries the absent arm, so it is an AND clause rather than a
        // plain equality; the next test pins what it matches.
        expect(where).not.toHaveProperty("deliveryStatus");
        // The other AND arm is the shop scope; the both-key-types spec covers what it matches.
        expect(where.AND).toEqual([
          {
            OR: [
              { deliveryStatus: "Ordered" },
              { deliveryStatus: null },
              { deliveryStatus: { isSet: false } },
            ],
          },
          { shopId: "shop-1" },
        ]);
      } else {
        expect(where).toEqual(expect.objectContaining({ deliveryStatus: status }));
      }
      expect(db.orders.count).toHaveBeenCalledWith({ where });
    },
  );

  it("finds an order whose deliveryStatus was never written under Ordered, and only under Ordered", async () => {
    const base = { shopId: "shop-1", isDeleted: false, status: "Paid" };
    const rows = [
      // Absent: written before the field existed. Matched by the isSet:false arm.
      { ...base, id: "legacy" },
      // Explicitly null: matched by the null arm, and by that arm only.
      { ...base, id: "null-status", deliveryStatus: null },
      { ...base, id: "ordered", deliveryStatus: "Ordered" },
      { ...base, id: "packed", deliveryStatus: "Packed" },
      { ...base, id: "delivered", deliveryStatus: "Delivered" },
    ];
    const idsFor = async (deliveryStatus: string) => {
      const { where } = await call({ deliveryStatus });
      return rows.filter((row) => matches(where, row)).map((row) => row.id);
    };

    // Both arms are load-bearing: drop the isSet:false arm and "legacy" goes,
    // drop the null arm and "null-status" goes.
    expect(await idsFor("Ordered")).toEqual(["legacy", "null-status", "ordered"]);
    expect(await idsFor("Packed")).toEqual(["packed"]);
    expect(await idsFor("Delivered")).toEqual(["delivered"]);
    expect(await idsFor("all")).toEqual([
      "legacy",
      "null-status",
      "ordered",
      "packed",
      "delivered",
    ]);
  });

  it("keeps the search term when a seller searches and filters on Ordered together", async () => {
    const { where } = await call({ deliveryStatus: "Ordered", search: "ada" });

    // The search owns OR; the delivery clause must be an AND arm, or assigning
    // OR here would silently drop the search term.
    expect(where.OR).toBeDefined();
    expect(Array.isArray(where.AND)).toBe(true);
    expect(where.AND).toEqual(
      expect.arrayContaining([
        {
          OR: [
            { deliveryStatus: "Ordered" },
            { deliveryStatus: null },
            { deliveryStatus: { isSet: false } },
          ],
        },
      ]),
    );

    const base = { shopId: "shop-1", isDeleted: false, status: "Paid" };
    const legacyAda = { ...base, id: "a", user: { name: "Ada" } };
    const orderedBob = { ...base, id: "b", deliveryStatus: "Ordered", user: { name: "Bob" } };
    expect(matches(where, legacyAda)).toBe(true);
    expect(matches(where, orderedBob)).toBe(false);
  });

  it("keeps a status filter and the Ordered delivery clause together", async () => {
    const { where } = await call({ status: "pending_payment", deliveryStatus: "Ordered" });

    expect(where.status).toBe("pending_payment");
    expect(where.AND).toEqual([
      {
        OR: [
          { deliveryStatus: "Ordered" },
          { deliveryStatus: null },
          { deliveryStatus: { isSet: false } },
        ],
      },
      { shopId: "shop-1" },
    ]);
    // Both clauses decide: a pending order with no delivery status is in, a paid
    // one with no delivery status is out.
    const base = { shopId: "shop-1", isDeleted: false };
    expect(matches(where, { ...base, id: "a", status: "pending_payment" })).toBe(true);
    expect(matches(where, { ...base, id: "b", status: "Paid" })).toBe(false);
  });

  it("refuses an unknown delivery status instead of returning the unfiltered list", async () => {
    const { res, next } = await call({ deliveryStatus: "Processing" });

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(400);
    expect(res.body.message).toContain('Unknown deliveryStatus "Processing"');
    expect(res.body.message).toContain("Ordered");
    // Nothing was read: an ignored filter and an empty result must not look the same.
    expect(db.orders.findMany).not.toHaveBeenCalled();
    expect(db.orders.count).not.toHaveBeenCalled();
  });

  it("applies no delivery clause for all, and still reads the list", async () => {
    const { res, where } = await call({ deliveryStatus: "all" });

    expect(res.statusCode).toBe(200);
    expect(where).not.toHaveProperty("deliveryStatus");
    // The only AND arm is the shop scope; no delivery clause rides along with it.
    expect(where.AND).toEqual([{ shopId: "shop-1" }]);
  });

  it("applies no delivery clause when the parameter is absent", async () => {
    const { where } = await call();

    expect(where).not.toHaveProperty("deliveryStatus");
    expect(where.AND).toEqual([{ shopId: "shop-1" }]);
  });
});
