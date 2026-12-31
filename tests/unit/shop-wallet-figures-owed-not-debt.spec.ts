// Row 1183 at the second call site: the admin queue's per-shop figures.
//
// shop-wallet-figures.ts carried its own copy of the owed formula - "how far availableMinor is
// under zero" - so the admin row printed a shortfall for a shop that was holding 1,000 against a
// 1,000 request nobody had decided. It reads the one definition in walletBalanceOf now, and these
// two cases are the states that tell the two apart: the same hold, once with a request and once
// with a debit.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { withdrawal_requests: { findMany: jest.fn(), aggregateRaw: jest.fn(async () => []) } },
}));
jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
  __esModule: true,
  readShopLedger: jest.fn(),
  heldMinorForShop: jest.fn(),
  reservedRefundHoldMinorForShop: jest.fn(),
}));

import prisma from "@packages/libs/prisma";
import {
  heldMinorForShop,
  readShopLedger,
  reservedRefundHoldMinorForShop,
} from "../../apps/order-service/src/utils/seller-ledger-write";
import { shopWalletFigures } from "../../apps/order-service/src/utils/shop-wallet-figures";

const db = prisma as any;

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
  db.withdrawal_requests.findMany.mockResolvedValue([]);
  (readShopLedger as jest.Mock).mockResolvedValue([credit(100000)]);
  (heldMinorForShop as jest.Mock).mockResolvedValue(0);
  (reservedRefundHoldMinorForShop as jest.Mock).mockResolvedValue(0);
});

it("shows nothing owed for a shop holding what it asked for", async () => {
  (heldMinorForShop as jest.Mock).mockResolvedValue(100000);
  db.withdrawal_requests.findMany.mockResolvedValue([{ amountMinor: 100000 }]);

  const figures = await shopWalletFigures("shop_1");

  expect(figures.availableMinor).toBe(0);
  expect(figures.owedMinor).toBe(0);
  expect(figures.heldMinor).toBe(100000);
  expect(figures.pendingRequestMinor).toBe(100000);
});

it("shows the shortfall for the same hold when a debit is what took the balance under", async () => {
  (readShopLedger as jest.Mock).mockResolvedValue([credit(100000), debit(100000)]);
  (heldMinorForShop as jest.Mock).mockResolvedValue(100000);

  const figures = await shopWalletFigures("shop_1");

  expect(figures.availableMinor).toBe(0);
  expect(figures.owedMinor).toBe(100000);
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
