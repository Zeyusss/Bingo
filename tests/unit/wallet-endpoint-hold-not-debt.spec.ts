// Row 1183 at the endpoint: the wallet used to answer a shop that was holding 1,000 against a
// 1,000 request with owedMinor 1000, because the owed figure was "how far availableMinor is under
// zero" and availableMinor subtracts the request. The seller then read a debt on their own page
// for money the platform was simply holding.
//
// The three figures the seller's screen shows in that state, from the real balance function:
// nothing available, nothing owed, 1,000 waiting. availableMinor stays clamped at zero, so the
// headline never prints a minus sign - the clamp is asserted here rather than assumed, because
// the fix must not have moved it.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    shops: { findUnique: jest.fn() },
    // The wallet payload carries the withdrawals switch, and the switch is the admin setting now.
    site_config: { findFirst: jest.fn() },
    withdrawal_requests: { findMany: jest.fn(), aggregateRaw: jest.fn(async () => []) },
  },
}));
// The release terms, doubled here rather than reached for real: this file is about the balance and
// the switch, and the ladder reads the same site_config row the switch does.
jest.mock("@packages/libs/seller-trust", () => ({
  __esModule: true,
  releaseTermsForShop: jest.fn(async () => ({
    days: 14,
    rung: "new",
    facts: null,
    thresholds: { minDeliveredOrders: 20, maxCaseRateBps: 300, minAccountAgeDays: 90, releaseBufferDays: 3 },
    shortfall: [],
  })),
}));
jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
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

const credit = (amountMinor: number) => ({
  direction: "credit",
  entryType: "sale_earning",
  amountMinor,
  availableAt: new Date("2026-12-01T00:00:00.000Z"),
});

const debit = (amountMinor: number) => ({
  direction: "debit",
  entryType: "chargeback_loss",
  amountMinor,
});

beforeEach(() => {
  jest.clearAllMocks();
  db.shops.findUnique.mockResolvedValue({ id: "shop_1" });
  db.withdrawal_requests.findMany.mockResolvedValue([]);
  (readShopLedger as jest.Mock).mockResolvedValue([credit(100000)]);
  (heldMinorForShop as jest.Mock).mockResolvedValue(0);
  (reservedRefundHoldMinorForShop as jest.Mock).mockResolvedValue(0);
  (paidDirectlyToSellerMinor as jest.Mock).mockResolvedValue(0);
  (unattributedMinorForShop as jest.Mock).mockResolvedValue({ minor: 0, count: 0 });
  (feeUnknownForShop as jest.Mock).mockResolvedValue({ count: 0, orderIds: [] });
  (discountMinorForShop as jest.Mock).mockResolvedValue(0);
});

it("answers nothing available and nothing owed when a request and a hold are the same money", async () => {
  (heldMinorForShop as jest.Mock).mockResolvedValue(100000);
  db.withdrawal_requests.findMany.mockResolvedValue([{ amountMinor: 100000 }]);

  const res = response();
  await getSellerWallet({ seller: { id: "seller_1" } }, res, jest.fn());

  expect(res.statusCode).toBe(200);
  // The clamp stays: the balance itself is under, but what can be asked for is zero, never a
  // negative the headline would print.
  expect(res.body.wallet.availableMinor).toBe(0);
  expect(res.body.wallet.owedMinor).toBe(0);
  expect(res.body.wallet.pendingRequestMinor).toBe(100000);
  expect(res.body.wallet.heldMinor).toBe(100000);
});

it("still answers the shortfall when a debit is what took the balance under", async () => {
  (readShopLedger as jest.Mock).mockResolvedValue([credit(100000), debit(250000)]);

  const res = response();
  await getSellerWallet({ seller: { id: "seller_1" } }, res, jest.fn());

  expect(res.body.wallet.availableMinor).toBe(0);
  expect(res.body.wallet.owedMinor).toBe(150000);
});

it("still answers the excess when a hold is larger than the credit behind it", async () => {
  (heldMinorForShop as jest.Mock).mockResolvedValue(250000);

  const res = response();
  await getSellerWallet({ seller: { id: "seller_1" } }, res, jest.fn());

  expect(res.body.wallet.availableMinor).toBe(0);
  expect(res.body.wallet.owedMinor).toBe(150000);
});

it("describes the recorded balance without calling it a ceiling on what the seller is owed", async () => {
  const res = response();
  await getSellerWallet({ seller: { id: "seller_1" } }, res, jest.fn());

  expect(res.body.wallet.caveat).toBe(
    "These figures are what the platform has recorded for your shop so far. They can change as refunds and bank disputes are posted. Orders without a recorded platform fee are counted separately and left out of these figures.",
  );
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

it("carries the switch itself, so the screen opens when the door does", async () => {
  // The one wiring the payload has: the field is the admin setting, not a literal. The seller page
  // draws its closed panel and its "you can enter an amount once withdrawals open" line from this
  // field alone, so a literal here would open the endpoint and leave the screen saying the door is
  // shut.
  (db.site_config.findFirst as jest.Mock).mockResolvedValueOnce({ withdrawalsOpen: true });
  const open = response();
  await getSellerWallet({ seller: { id: "seller_1" } }, open, jest.fn());
  expect(open.body.wallet.withdrawalsOpen).toBe(true);

  (db.site_config.findFirst as jest.Mock).mockResolvedValueOnce({ withdrawalsOpen: false });
  const shut = response();
  await getSellerWallet({ seller: { id: "seller_1" } }, shut, jest.fn());
  expect(shut.body.wallet.withdrawalsOpen).toBe(false);
});
