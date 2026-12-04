// The admin dashboard's Edit / Delete / Restore buttons hit seller-only routes,
// so every one of them 403'd. Admins now go through admin-* routes that skip
// the shop-ownership check; sellers must still be refused on someone else's
// product.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    products: { findUnique: jest.fn(), findFirst: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
  },
}));
jest.mock("@packages/libs/validation/sanitizeHtml", () => ({ sanitizeRichHtml: (h: string) => h }));
jest.mock("../../apps/product-service/src/utils/check-product-update", () => ({ checkProductUpdate: () => null }));

import prisma from "@packages/libs/prisma";
import {
  deleteProduct,
  restoreProduct,
  updateProduct,
} from "../../apps/product-service/src/controllers/product/products";

const db = prisma as any;
const pid = "64b7f0f0f0f0f0f0f0f0f0f0";

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
  db.products.update.mockResolvedValue({ id: pid, isDeleted: true, deletedAt: new Date() });
  db.products.updateMany.mockResolvedValue({ count: 1 });
});

it("lets an admin delete a product they do not own", async () => {
  db.products.findUnique.mockResolvedValue({ id: pid, shopId: "shop-1", isDeleted: false });
  const res = makeRes();
  await deleteProduct({ params: { productId: pid }, role: "admin" } as any, res, jest.fn());

  expect(res.status).toHaveBeenCalledWith(200);
  expect(db.products.update).toHaveBeenCalled();
});

it("still refuses a seller deleting someone else's product", async () => {
  db.products.findUnique.mockResolvedValue({ id: pid, shopId: "shop-1", isDeleted: false });
  const res = makeRes();
  await deleteProduct(
    { params: { productId: pid }, role: "seller", seller: { shop: { id: "shop-2" } } } as any,
    res,
    jest.fn(),
  );

  expect(res.status).toHaveBeenCalledWith(403);
  expect(db.products.update).not.toHaveBeenCalled();
});

it("lets an admin restore a deleted product", async () => {
  db.products.findUnique.mockResolvedValue({ id: pid, shopId: "shop-1", isDeleted: true });
  const res = makeRes();
  await restoreProduct({ params: { productId: pid }, role: "admin" } as any, res, jest.fn());

  expect(res.status).toHaveBeenCalledWith(200);
  expect(db.products.update).toHaveBeenCalledWith({
    where: { id: pid },
    data: { isDeleted: false, deletedAt: null },
  });
});

it("lets an admin update a product without crashing on the missing seller", async () => {
  const existing = {
    id: pid,
    title: "Old",
    stock: 5,
    regular_price: 100,
    sale_price: 90,
    category: "c",
    subCategory: "s",
    tags: [],
    starting_date: null,
    ending_date: null,
    detailed_description: "d",
  };
  db.products.findFirst.mockResolvedValue(existing);
  db.products.findUnique.mockResolvedValue(existing);
  const res = makeRes();
  await updateProduct(
    { params: { productId: pid }, role: "admin", body: { title: "New" } } as any,
    res,
    jest.fn(),
  );

  expect(db.products.findFirst).toHaveBeenCalledWith({ where: { id: pid } });
  expect(res.status).toHaveBeenCalledWith(200);
});
