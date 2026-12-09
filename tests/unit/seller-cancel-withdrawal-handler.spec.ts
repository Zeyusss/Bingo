// Drive the seller cancellation handler against the same stateful Prisma seam it uses in
// production. The route-table scan cannot catch an argument-shape mistake before the row is
// read, so these cases assert the handler's observable result and persisted transition.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    shops: { findUnique: jest.fn() },
    withdrawal_requests: {
      findUnique: jest.fn(),
      updateMany: jest.fn(),
    },
    ledger_entries: { findMany: jest.fn() },
    orders: { findMany: jest.fn() },
  },
}));
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  __esModule: true,
  logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import prisma from "@packages/libs/prisma";
import { sellerCancelWithdrawal } from "../../apps/order-service/src/controllers/order/withdrawals";

const shops = prisma.shops as any;
const withdrawals = prisma.withdrawal_requests as any;

const response = () => {
  const res: any = { statusCode: 0, body: null };
  res.status = (code: number) => {
    res.statusCode = code;
    return res;
  };
  res.json = (body: any) => {
    res.body = body;
    return res;
  };
  return res;
};

const pending = {
  id: "wd_1",
  shopId: "shop_owner",
  sellerId: "seller_1",
  amountMinor: 50000,
  currency: "EGP",
  methodMasked: "Vodafone ****5678",
  status: "pending",
};

beforeEach(() => {
  jest.clearAllMocks();
  let stored: any = { ...pending };
  const otherShop = { ...pending, id: "wd_other", shopId: "shop_other" };
  shops.findUnique.mockImplementation(async ({ where }: any) => {
    if (where.sellerId === "seller_1") return { id: "shop_owner" };
    if (where.sellerId === "seller_2") return { id: "shop_other" };
    return null;
  });
  withdrawals.findUnique.mockImplementation(async ({ where }: any) => {
    if (where.id === stored.id) return { ...stored };
    if (where.id === otherShop.id) return { ...otherShop };
    return null;
  });
  withdrawals.updateMany.mockImplementation(async ({ where, data }: any) => {
    if (where.id !== stored.id || where.status !== stored.status) return { count: 0 };
    stored = { ...stored, ...data };
    return { count: 1 };
  });
  (withdrawals as any).__stored = () => ({ ...stored });
});

const call = async (sellerId: string, id = "wd_1") => {
  const res = response();
  const next = jest.fn();
  await sellerCancelWithdrawal(
    { seller: { id: sellerId }, params: { id } },
    res,
    next,
  );
  return { res, next };
};

describe("sellerCancelWithdrawal handler", () => {
  it("answers a request from another shop exactly as it answers a missing row", async () => {
    const missing = await call("seller_1", "missing");
    const otherShop = await call("seller_1", "wd_other");

    expect(missing.next).not.toHaveBeenCalled();
    expect(otherShop.next).not.toHaveBeenCalled();
    expect(otherShop.res.statusCode).toBe(missing.res.statusCode);
    expect(otherShop.res.body).toEqual(missing.res.body);
  });

  it("cancels the caller's pending request through the decision helper", async () => {
    const { res, next } = await call("seller_1");

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(200);
    expect((withdrawals as any).__stored()).toMatchObject({ status: "cancelled" });
    expect(withdrawals.updateMany).toHaveBeenCalledWith({
      where: { id: "wd_1", status: "pending" },
      data: expect.objectContaining({ status: "cancelled" }),
    });
  });
});
