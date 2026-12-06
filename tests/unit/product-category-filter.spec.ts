// The seller product list's category filter.
//
// `req.query.category` went into `contains` unescaped while the search term two
// blocks above ran escapeRegex, and the Mongo connector turns `contains` into a
// regex. So a category named "Home (Decor)" - a real value from the shop's own
// category list, and an option in the seller's dropdown - matched nothing, "("
// or "[" was an invalid pattern that threw at the count and answered 500, and
// "." or ".*" matched every product. Measured on a replica set against a shop
// holding Electronics, Clothes and Home (Decor): "(" threw, "Home (Decor)"
// returned 0 rows, "." returned all 3, "Elect" returned 1.
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: { get: jest.fn(), del: jest.fn(), set: jest.fn() } }));
jest.mock("@packages/libs/logs/structured-logger", () => {
  const logger = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() };
  return { createLogger: () => logger };
});
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    products: { findMany: jest.fn(), count: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import { getShopProducts } from "../../apps/product-service/src/controllers/product/products";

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

const list = async (query: Record<string, string>) => {
  const req: any = { seller: { shop: { id: "shop-1" } }, query: { page: "1", limit: "10", ...query } };
  const res = makeRes();
  const next = jest.fn();
  await getShopProducts(req, res, next);
  return { res, next, where: db.products.findMany.mock.calls[0]?.[0]?.where };
};

beforeEach(() => {
  jest.clearAllMocks();
  db.products.findMany.mockResolvedValue([]);
  db.products.count.mockResolvedValue(0);
});

it("escapes the category before it becomes a pattern", async () => {
  const { where } = await list({ category: "Home (Decor)" });
  expect(where.category).toEqual({ contains: "Home \\(Decor\\)", mode: "insensitive" });
});

// Named for what it proves: the mocked prisma returns the row whatever the where
// says, so this pins the escaped clause and a 200, not that the database found
// anything - the escaped-value test above is the one that carries the behaviour.
it("answers 200 for a category whose name has brackets, with the escaped clause", async () => {
  db.products.count.mockResolvedValue(1);
  db.products.findMany.mockResolvedValue([{ id: "p1", category: "Home (Decor)" }]);

  const { res, where } = await list({ category: "Home (Decor)" });

  expect(res.statusCode).toBe(200);
  expect(res.body.products).toHaveLength(1);
  expect(where.category.contains).toBe("Home \\(Decor\\)");
});

it("does not turn a dot into a match-everything pattern", async () => {
  const { where } = await list({ category: "." });
  expect(where.category.contains).toBe("\\.");
});

it("leaves an ordinary category alone", async () => {
  const { where } = await list({ category: "Electronics" });
  expect(where.category.contains).toBe("Electronics");
});

it("adds no category clause for all", async () => {
  const { where } = await list({ category: "all" });
  expect(where).not.toHaveProperty("category");
});
