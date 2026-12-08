// Row 928: a seller cannot end a discount.
//
// Clearing the sale price field and saving sends `sale_price: ""`, and the
// controller refused it with "sale_price must be a number greater than 0" - a rule
// the seller had not broken. Omitting the field instead kept the stored discount,
// so the only way to end a sale was to type the regular price into the sale box,
// which nothing told the seller to do.
//
// An empty field is now the request to end the sale: the price to pay becomes the
// regular price, which is how this file stores "no discount". A value that is
// neither empty nor a usable price is still refused, and the message now says what
// the field takes.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    products: {
      updateMany: jest.fn(),
      findUnique: jest.fn(),
    },
  },
}));

import prisma from "@packages/libs/prisma";
import { applyProductUpdate } from "../../apps/product-service/src/controllers/product/products";

const db = prisma as any;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

/** A product on sale: 300 regular, 200 as the price to pay. */
const existing = {
  id: "p1",
  title: "Lamp",
  detailed_description: "<p>Lamp</p>",
  regular_price: 300,
  sale_price: 200,
  category: "home",
  subCategory: "light",
  tags: ["home"],
  stock: 5,
  starting_date: null,
  ending_date: null,
};

const save = async (body: Record<string, unknown>) => {
  const res = makeRes();
  const next = jest.fn();
  db.products.updateMany.mockResolvedValue({ count: 1 });
  db.products.findUnique.mockResolvedValue({ ...existing });
  await applyProductUpdate("p1", body, { ...existing }, res, next);
  return { res, next };
};

const storedSalePrice = () => db.products.updateMany.mock.calls[0][0].data.sale_price;

beforeEach(() => {
  jest.clearAllMocks();
});

it("ends the sale when the field arrives empty", async () => {
  const { res, next } = await save({ sale_price: "" });

  expect(next).not.toHaveBeenCalled();
  expect(storedSalePrice()).toBe(300);
  expect(res.status).toHaveBeenCalledWith(200);
});

it("follows a regular price lowered in the same save that ends the sale", async () => {
  const { next } = await save({ sale_price: "", regular_price: "150" });

  expect(next).not.toHaveBeenCalled();
  expect(storedSalePrice()).toBe(150);
});

it("keeps a stored discount when the request does not mention the sale price", async () => {
  // Silence is not a clear: an edit that only renames the product must not end
  // the sale as a side effect.
  await save({ title: "Lamp, large" });

  expect(storedSalePrice()).toBe(200);
});

it("refuses a value that is not a price, and says how to end the sale", async () => {
  // The sentence is the seller's, in the same words as the hint beside the field:
  // no column name, and it says what the field takes rather than naming a rule
  // they did not break.
  const { next } = await save({ sale_price: "abc" });

  expect(db.products.updateMany).not.toHaveBeenCalled();
  expect(next.mock.calls[0][0].message).toBe(
    "Sale price must be above 0, or leave it empty to end the sale",
  );
});

it("refuses zero the same way, because zero is not a price either", async () => {
  const { next } = await save({ sale_price: 0 });

  expect(db.products.updateMany).not.toHaveBeenCalled();
  expect(next.mock.calls[0][0].message).toMatch(/leave it empty to end the sale/);
});
