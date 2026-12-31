// The wallet's available figure and the request route's cap are the same subtraction.
//
// A pending request is money spoken for. If the wallet screen offers the balance without
// taking it off, the seller is invited to ask for money twice; if the screen takes it off
// itself, there are two subtractions and one of them will drift. So the endpoint does it,
// once, and this case pins that it does.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    shops: { findUnique: jest.fn() },
    withdrawal_requests: { findMany: jest.fn(), aggregateRaw: jest.fn(async () => []) },
  },
}));
jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
  releaseDelayDaysForShop: jest.fn(async () => 7),
  __esModule: true,
  readShopLedger: jest.fn(),
  heldMinorForShop: jest.fn(),
  reservedRefundHoldMinorForShop: jest.fn(),
  paidDirectlyToSellerMinor: jest.fn(),
  unattributedMinorForShop: jest.fn(),
  feeUnknownForShop: jest.fn(),
  discountMinorForShop: jest.fn(),
  syncSellerLedgerForOrder: jest.fn(),
}));
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  __esModule: true,
  logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import prisma from "@packages/libs/prisma";
import {
  discountMinorForShop,
  feeUnknownForShop,
  heldMinorForShop,
  paidDirectlyToSellerMinor,
  readShopLedger,
  reservedRefundHoldMinorForShop,
  unattributedMinorForShop,
} from "../../apps/order-service/src/utils/seller-ledger-write";
import { getSellerWallet } from "../../apps/order-service/src/controllers/order/wallet";

const db = prisma as any;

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

beforeEach(() => {
  jest.clearAllMocks();
  db.shops.findUnique.mockResolvedValue({ id: "shop_1" });
  db.withdrawal_requests.findMany.mockResolvedValue([]);
  (readShopLedger as jest.Mock).mockResolvedValue([
    {
      direction: "credit",
      entryType: "sale_earning",
      amountMinor: 500_000,
      availableAt: new Date("2026-12-01T00:00:00.000Z"),
    },
  ]);
  (heldMinorForShop as jest.Mock).mockResolvedValue(0);
  // Nothing reserved in these cases: they are about the pending-request subtraction, and a
  // hold here would move the figure they pin.
  (reservedRefundHoldMinorForShop as jest.Mock).mockResolvedValue(0);
  (paidDirectlyToSellerMinor as jest.Mock).mockResolvedValue(0);
  (unattributedMinorForShop as jest.Mock).mockResolvedValue({ minor: 0, count: 0, orderIds: [] });
  (feeUnknownForShop as jest.Mock).mockResolvedValue({ count: 0, orderIds: [] });
  (discountMinorForShop as jest.Mock).mockResolvedValue(0);
});

describe("the wallet's available figure", () => {
  it("is what the seller has, and a pending request is already off it", async () => {
    db.withdrawal_requests.findMany.mockResolvedValue([{ amountMinor: 100_000 }]);
    const res = response();

    await getSellerWallet({ seller: { id: "seller_1" } }, res, jest.fn());

    expect(res.statusCode).toBe(200);
    expect(res.body.wallet.grossEarnedMinor).toBe(500_000);
    expect(res.body.wallet.pendingRequestMinor).toBe(100_000);
    expect(res.body.wallet.availableMinor).toBe(400_000);
    // Read in the statuses the caps count, which is what makes the two agree.
    // The read is raw now, so the assertion is on the pipeline's own match: the shop in both id
    // forms, and the statuses the caps count.
    const match = (db.withdrawal_requests.aggregateRaw as jest.Mock).mock.calls[0][0].pipeline[0].$match;
    expect(match).toEqual({
      shopId: { $in: [{ $oid: "shop_1" }, "shop_1"] },
      status: { $in: ["pending", "approved"] },
    });
  });

  it("offers the whole balance when nothing has been asked for", async () => {
    const res = response();
    await getSellerWallet({ seller: { id: "seller_1" } }, res, jest.fn());
    expect(res.body.wallet.availableMinor).toBe(500_000);
    expect(res.body.wallet.owedMinor).toBe(0);
    expect(res.body.wallet.pendingRequestMinor).toBe(0);
  });

  it("reports a balance under zero as nothing available plus the shortfall", async () => {
    // A chargeback for more than the shop has earned. The ledger's sum is negative and the
    // page must not print it: what can be withdrawn is zero, and the shortfall gets its own
    // line so the headline and the form still agree.
    (readShopLedger as jest.Mock).mockResolvedValue([
      {
        direction: "credit",
        entryType: "sale_earning",
        amountMinor: 100_000,
        availableAt: new Date("2026-12-01T00:00:00.000Z"),
      },
      { direction: "debit", entryType: "chargeback_loss", amountMinor: 300_000 },
    ]);

    const res = response();
    await getSellerWallet({ seller: { id: "seller_1" } }, res, jest.fn());

    expect(res.body.wallet.availableMinor).toBe(0);
    expect(res.body.wallet.owedMinor).toBe(200_000);
    expect(res.body.wallet.availableMinor).toBeGreaterThanOrEqual(0);
  });

  it("adds up several pending requests rather than reading the first", async () => {
    db.withdrawal_requests.findMany.mockResolvedValue([
      { amountMinor: 100_000 },
      { amountMinor: 50_000 },
    ]);
    const res = response();
    await getSellerWallet({ seller: { id: "seller_1" } }, res, jest.fn());
    expect(res.body.wallet.pendingRequestMinor).toBe(150_000);
    expect(res.body.wallet.availableMinor).toBe(350_000);
  });
});

// The pending rows are read raw now, so the raw member answers from the same stub each case
// already arms: one arming, two paths, and a case cannot pass by arming only the one the code
// stopped using. The rows come back in the database's shape, `_id` included.
beforeEach(() => {
  (db.withdrawal_requests.aggregateRaw as jest.Mock).mockImplementation(async () => {
    const rows = (await (db.withdrawal_requests.findMany as jest.Mock)()) ?? [];
    return rows.map((row: any, index: number) => ({
      _id: { $oid: `wd-${index}` },
      status: row.status ?? "pending",
      ...("amountMinor" in row ? { amountMinor: row.amountMinor } : {}),
    }));
  });
});
