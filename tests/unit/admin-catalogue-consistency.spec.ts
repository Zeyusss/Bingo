// Two admin actions that used to leave the catalogue inconsistent: restoring a
// retired seller brought back products they had deleted on purpose, and
// deleting a category left its products pointing at nothing.
jest.mock("@packages/libs/imagekit", () => ({
  imagekit: { upload: jest.fn(), deleteFile: jest.fn(), url: jest.fn() },
}));

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    sellers: { update: jest.fn() },
    shops: { update: jest.fn() },
    products: { updateMany: jest.fn(), count: jest.fn() },
    site_config: { findFirst: jest.fn(), update: jest.fn() },
  },
}));

jest.mock("../../apps/admin-service/src/utils/admin-audit", () => ({
  auditAdminAction: jest.fn().mockResolvedValue(undefined),
}));

jest.mock("@packages/error-handler/send-api-error", () => ({
  sendApiError: jest.fn((res: any, status: number, message: string) => {
    res.status(status).json({ status: "error", message });
    return res;
  }),
}));

import prisma from "@packages/libs/prisma";
import { restoreSeller } from "../../apps/admin-service/src/controllers/admin/sellers";
import { deleteCategory } from "../../apps/admin-service/src/controllers/admin/categories";

const db = prisma as any;
const sid = "64b7f0f0f0f0f0f0f0f0f0f0";

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
  db.sellers.update.mockResolvedValue({ id: sid, email: "s@example.com" });
  db.shops.update.mockResolvedValue({});
  db.products.updateMany.mockResolvedValue({ count: 1 });
  db.products.count.mockResolvedValue(0);
  db.site_config.update.mockResolvedValue({ categories: ["Mugs"] });
});

describe("restoreSeller", () => {
  it("brings back only the products the shop deletion hid", async () => {
    const retiredAt = new Date("2026-12-01T00:00:00Z");
    db.sellers.update.mockResolvedValue({
      id: sid,
      email: "s@example.com",
      shop: { id: "shop-1", deletedAt: retiredAt },
    });

    await restoreSeller({ params: { sellerId: sid } } as any, makeRes(), jest.fn());

    expect(db.products.updateMany).toHaveBeenCalledWith({
      where: {
        shopId: "shop-1",
        isDeleted: true,
        OR: [
          { deletedAt: null },
          { deletedAt: { isSet: false } },
          { deletedAt: retiredAt },
        ],
      },
      data: { isDeleted: false, deletedAt: null },
    });
  });

  it("still restores the products when the shop recorded no deletion time", async () => {
    // A plain retire (purgeProducts false) and every retire from before the
    // stamp existed leave the products hidden with no date of their own.
    db.sellers.update.mockResolvedValue({
      id: sid,
      email: "s@example.com",
      shop: { id: "shop-1", deletedAt: null },
    });

    await restoreSeller({ params: { sellerId: sid } } as any, makeRes(), jest.fn());

    expect(db.products.updateMany).toHaveBeenCalledWith({
      where: {
        shopId: "shop-1",
        isDeleted: true,
        OR: [{ deletedAt: null }, { deletedAt: { isSet: false } }],
      },
      data: { isDeleted: false, deletedAt: null },
    });
  });

});

describe("deleteCategory", () => {
  it("refuses while products still use the category", async () => {
    db.site_config.findFirst.mockResolvedValue({ id: "c1", categories: ["Mugs"], subCategories: {} });
    db.products.count.mockResolvedValue(4);
    const res = makeRes();

    await deleteCategory({ params: { name: "Mugs" } } as any, res, jest.fn());

    expect(res.status).toHaveBeenCalledWith(409);
    expect(db.site_config.update).not.toHaveBeenCalled();
  });

  it("deletes a category nothing uses", async () => {
    db.site_config.findFirst.mockResolvedValue({ id: "c1", categories: ["Mugs"], subCategories: {} });
    const res = makeRes();

    await deleteCategory({ params: { name: "Mugs" } } as any, res, jest.fn());

    expect(db.site_config.update).toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
  });
});
