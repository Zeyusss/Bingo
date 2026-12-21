// The seller order list's id search.
//
// The seller table prints the last six characters of an order id, and the
// search built `{ id: { contains: search, mode: "insensitive" } }` for a hex
// term of six to twenty-four characters. Prisma coerces the operand to an
// ObjectId, so that filter does not match nothing - it fails: a shorter-than-24
// hex string throws "Malformed ObjectID", and exactly 24 hex characters panics
// the query engine. Through the handler that was a 500 on the seller's order
// list for any hex-ish search, and the try/catch around it wrapped an object
// literal, so it never caught anything. The id arm is now the same range the
// admin lists use: the ids that start with the prefix, which the _id index
// answers.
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
    order_events: { findMany: jest.fn(async () => []) },
    order_cases: { findMany: jest.fn(async () => []), aggregateRaw: jest.fn(async () => []) },
    ledger_entries: { findMany: jest.fn(async () => []) },
  },
}));

import prisma from "@packages/libs/prisma";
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

const search = async (term: string) => {
  const req: any = { seller: { id: "seller-1" }, query: { page: "1", limit: "10", search: term } };
  const res = makeRes();
  const next = jest.fn();
  await getSellerOrders(req, res, next);
  return { res, next, where: db.orders.findMany.mock.calls[0]?.[0]?.where };
};

beforeEach(() => {
  jest.clearAllMocks();
  db.shops.findUnique.mockResolvedValue({ id: "shop-1" });
  db.orders.findMany.mockResolvedValue([]);
  db.orders.count.mockResolvedValue(0);
});

it("finds the row from the six characters the table prints", async () => {
  const { res, where } = await search("abcdef");

  expect(res.statusCode).toBe(200);
  expect(where.OR[0]).toEqual({
    id: { gte: "abcdef000000000000000000", lt: "abcdf0000000000000000000" },
  });
});

it("does not use the id arm for a five-character term", async () => {
  const { where } = await search("abcde");
  expect(where.OR).toHaveLength(1);
  expect(where.OR.some((arm: any) => "id" in arm)).toBe(false);
});

it("matches a full id exactly", async () => {
  const { where } = await search("507F1F77BCF86BCD1A23DEAD");
  expect(where.OR[0]).toEqual({ id: "507f1f77bcf86bcd1a23dead" });
});

it("still searches a name, without an id arm", async () => {
  const { res, where } = await search("buyer one");
  expect(res.statusCode).toBe(200);
  expect(where.OR).toHaveLength(1);
  expect(where.OR[0]).toEqual({ user: { name: { contains: "buyer one", mode: "insensitive" } } });
});

it("escapes the term before it becomes a pattern", async () => {
  const { where } = await search("buyer+tag@example.com");

  // contains on the Mongo connector is a regex, so the emitted value has to be
  // the escaped string: the metacharacters are matched literally.
  expect(where.OR[0]).toEqual({
    user: { name: { contains: "buyer\\+tag@example\\.com", mode: "insensitive" } },
  });
  // And no arm on the buyer's email: sellers do not search by it.
  expect(JSON.stringify(where)).not.toContain('"email"');
});

it("finds the buyer from a term with + and ( in it, instead of erroring or missing", async () => {
  // `items` is on the row because the relation is always there: the projection
  // maps it, and a fake without it tests a shape the database never returns.
  db.orders.findMany.mockResolvedValue([{ id: "order-1", user: { name: "Buyer+Tag" }, items: [] }]);
  db.orders.count.mockResolvedValue(1);

  const { res, where } = await search("buyer+(tag");

  expect(res.statusCode).toBe(200);
  expect(res.body.orders).toHaveLength(1);
  expect(where.OR[0].user.name.contains).toBe("buyer\\+\\(tag");
});

it("does not return a row whose id merely contains the term", async () => {
  const { where } = await search("abcdef");
  const arm = where.OR[0].id;
  // Hex strings of equal length compare in byte order, which is how Mongo
  // orders ObjectIds, so this is the range test the database runs.
  const startsWith = "abcdef0123456789abcdef01";
  const containsOnly = "00abcdef0123456789abcdef";
  expect(startsWith >= arm.gte && startsWith < arm.lt).toBe(true);
  expect(containsOnly >= arm.gte && containsOnly < arm.lt).toBe(false);
});
