// Row 422. The admin seller panel's "Unique Buyers" was `totalBuyerPurchases += 1`
// for every order that counts as a sale, so a buyer who ordered forty times read as
// forty buyers. It now counts distinct buyer ids over the same sale orders. The
// query selects the order's userId for this; the response view still drops the
// orders themselves, so the id never leaves the handler.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: { get: jest.fn(), del: jest.fn(), set: jest.fn() } }));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => {
  const logger = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() };
  return { createLogger: () => logger };
});
jest.mock("../../apps/admin-service/src/controllers/admin/seller-retirement", () => ({
  retireSeller: jest.fn(async () => ({})),
}));
jest.mock("../../apps/admin-service/src/utils/admin-audit", () => ({
  auditAdminAction: jest.fn(async () => ({})),
}));
jest.mock("@packages/libs/imagekit", () => ({
  __esModule: true,
  imagekit: { url: jest.fn(), upload: jest.fn(), deleteFile: jest.fn() },
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    sellers: { findUnique: jest.fn() },
    productAnalytics: { findMany: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import { getSellerDetails } from "../../apps/admin-service/src/controllers/admin/sellers";

const db = prisma as any;
const sellerId = "64b7f0f0f0f0f0f0f0f0f0f0";

const order = (userId: string, extra: any = {}) => ({
  userId, total: 10, status: "Paid", isDeleted: false, ...extra,
});

const run = async (orders: any[]) => {
  db.sellers.findUnique.mockResolvedValue({
    id: sellerId,
    name: "S",
    email: "s@example.com",
    shop: { id: "shop1", products: [], followers: [], orders },
  });
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  await getSellerDetails({ params: { sellerId } } as any, res, jest.fn());
  return res.json.mock.calls[0][0];
};

beforeEach(() => jest.clearAllMocks());

describe("admin seller panel, Unique Buyers", () => {
  it("counts a buyer who ordered three times once", async () => {
    const body = await run([order("u1"), order("u1"), order("u1")]);
    expect(body.uniqueBuyersCount).toBe(1);
  });

  it("counts two buyers as two, and ignores orders that took no money", async () => {
    const body = await run([
      order("u1"),
      order("u1"),
      order("u2"),
      order("u3", { status: "Cancelled" }),
      order("u4", { isDeleted: true }),
    ]);
    expect(body.uniqueBuyersCount).toBe(2);
  });

  it("asks the database for the order's userId, which the count needs", async () => {
    await run([]);
    const select = db.sellers.findUnique.mock.calls[0][0].select;
    expect(select.shop.select.orders.select.userId).toBe(true);
  });
});
