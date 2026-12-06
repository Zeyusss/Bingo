// The admin dashboard's Edit / Delete / Restore buttons hit seller-only routes,
// so every one of them 403'd. Admins now have their own controllers and routes;
// sellers still get refused on someone else's product.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    products: { findUnique: jest.fn(), findFirst: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
    // The audit row is written through here. Without the model the write throws,
    // writeAuditLog swallows it (packages/libs/audit/audit-log.ts:66-68, best
    // effort by design), and every test in this file passed whether the audit
    // entry existed or not.
    audit_logs: { create: jest.fn().mockResolvedValue({}) },
  },
}));
jest.mock("@packages/libs/validation/sanitizeHtml", () => ({ sanitizeRichHtml: (h: string) => h }));
jest.mock("../../apps/product-service/src/utils/check-product-update", () => ({ checkProductUpdate: () => null }));
jest.mock("@packages/libs/logs/send-logs", () => ({ sendLog: jest.fn().mockResolvedValue(undefined) }));

import prisma from "@packages/libs/prisma";
import { sendLog } from "@packages/libs/logs/send-logs";
import {
  adminDeleteProduct,
  adminRestoreProduct,
  adminUpdateProduct,
} from "../../apps/product-service/src/controllers/product/admin-products";
import { deleteProduct } from "../../apps/product-service/src/controllers/product/products";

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

it("lets an admin delete a product they do not own, and logs it", async () => {
  db.products.findUnique.mockResolvedValue({ id: pid, title: "T", shopId: "shop-1", isDeleted: false });
  const res = makeRes();
  // `admin: { id: "a2" }` is a decoy: a second admin identity beside the
  // operator, mirroring two different admin tokens on one request - an admin
  // cookie for A as primary, an admin bearer for B beside it - which is the one
  // shape where a fallback to `req.admin` names the wrong admin. The record must
  // be filed against `req.user`, so a reintroduced `req.admin?.id ?? req.user?.id`
  // would log a2.
  await adminDeleteProduct(
    { params: { productId: pid }, user: { id: "a1", role: "admin" }, admin: { id: "a2", role: "admin" } } as any,
    res,
    jest.fn(),
  );

  expect(res.status).toHaveBeenCalledWith(200);
  expect(sendLog).toHaveBeenCalledWith(expect.objectContaining({ message: "Admin delete product" }));
  // The identity resolves: the log's userId and the audit row's actor are the
  // operator isAdmin put on `req.user`, not a fallback to whoever else is signed
  // in. This is the line that would go quiet if that middleware regressed.
  expect(sendLog).toHaveBeenCalledWith(expect.objectContaining({ userId: "a1" }));
  // The audit row is the record that survives the log pipeline, and it carries
  // the same operator: the row a later reviewer reads must not name a2 either.
  expect(db.audit_logs.create).toHaveBeenCalledWith({
    data: expect.objectContaining({
      actorType: "admin",
      actorId: "a1",
      action: "product.delete",
      targetType: "product",
      targetId: pid,
    }),
  });
});

it("lets an admin restore a deleted product", async () => {
  db.products.findUnique.mockResolvedValue({ id: pid, title: "T", shopId: "shop-1", isDeleted: true });
  const res = makeRes();
  await adminRestoreProduct({ params: { productId: pid }, user: { id: "a1", role: "admin" } } as any, res, jest.fn());

  expect(res.status).toHaveBeenCalledWith(200);
  expect(db.products.update).toHaveBeenCalledWith({
    where: { id: pid },
    data: { isDeleted: false, deletedAt: null },
  });
  expect(db.audit_logs.create).toHaveBeenCalledWith({
    data: expect.objectContaining({ actorId: "a1", action: "product.restore", targetId: pid }),
  });
});

it("lets an admin update a product without a seller session", async () => {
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
    shopId: "shop-1",
  };
  db.products.findUnique.mockResolvedValue(existing);
  const res = makeRes();
  await adminUpdateProduct(
    { params: { productId: pid }, user: { id: "a1", role: "admin" }, body: { title: "New" } } as any,
    res,
    jest.fn(),
  );

  expect(res.status).toHaveBeenCalledWith(200);
  expect(sendLog).toHaveBeenCalledWith(expect.objectContaining({ message: "Admin update product" }));
  expect(db.audit_logs.create).toHaveBeenCalledWith({
    data: expect.objectContaining({ actorId: "a1", action: "product.update", targetId: pid }),
  });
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
