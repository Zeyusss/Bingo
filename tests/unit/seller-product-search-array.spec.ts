// The seller's product list when the search box sends the parameter twice.
//
// `?search=a&search=b` arrives as an array. Every text arm coerced it to a
// scalar before building its filter; the `tags` arm passed it straight into
// Prisma's `has`, which takes one element and throws on an array - so the whole
// seller list answered 500 for a query string anyone can type.
//
// The mock below rejects a non-string `has` the way Prisma does, instead of
// returning rows whatever it is given: a mock that ignored the argument would
// pass with the bug still in place.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { products: { findMany: jest.fn(), count: jest.fn() } },
}));

import prisma from "@packages/libs/prisma";
import { getShopProducts } from "../../apps/product-service/src/controllers/product/products";

const db = prisma as any;
const next = jest.fn();

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const tagsArm = (call: any) =>
  (call?.where?.OR ?? []).find((arm: any) => arm.tags)?.tags;

beforeEach(() => {
  jest.clearAllMocks();
  db.products.count.mockResolvedValue(0);
  db.products.findMany.mockImplementation(async (args: any) => {
    const tags = tagsArm(args);
    if (tags && typeof tags.has !== "string") {
      throw new Error("Invalid value provided. Expected String, provided Array.");
    }
    return [];
  });
});

const request = (query: Record<string, any>) => {
  const res = makeRes();
  return getShopProducts(
    { query, seller: { shop: { id: "shop-1" } } } as any,
    res as any,
    next as any,
  ).then(() => res);
};

it("answers the seller list when the search parameter arrives twice", async () => {
  const res = await request({ search: ["shirt", "linen"] });

  expect(next).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(200);
  expect(tagsArm(db.products.findMany.mock.calls[0][0])).toEqual({ has: "shirt" });
});

it("still matches the tags arm on a plain search", async () => {
  const res = await request({ search: "linen" });

  expect(next).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(200);
  expect(tagsArm(db.products.findMany.mock.calls[0][0])).toEqual({ has: "linen" });
});
