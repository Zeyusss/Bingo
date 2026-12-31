// The route's answer to a key that collided with a row this shop does not own.
//
// The branch this pins is one sentence: the refusal a seller reads when another shop's row holds
// the id their request sent. Without it the
// commit's key-conflict outcome falls through to the headroom arm, which reads
// committed.pendingMinor - undefined on that outcome - and the seller is told
// "You can request up to NaN EGP right now." So the case asserts the sentence, not the
// status: a 409 with a NaN in it would still be a 409.
//
// Withdrawals are closed in production (WITHDRAWALS_OPEN is false), so the gate is opened
// for this file only, which is the world this branch runs in once the flag flips.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    shops: { findUnique: jest.fn() },
    seller_payout_methods: { findFirst: jest.fn() },
    withdrawal_requests: {
      findUnique: jest.fn(),
      findMany: jest.fn(),
      // The pending rows are read raw now; a typed filter on `shopId` cannot ask an
      // `@db.ObjectId` column for the plain string it also holds.
      aggregateRaw: jest.fn(async () => []),
      create: jest.fn(),
    },
    withdrawal_holds: { create: jest.fn() },
    $transaction: jest.fn(),
  },
}));
jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
  __esModule: true,
  readShopLedger: jest.fn(),
  heldMinorForShop: jest.fn(),
  reservedRefundHoldMinorForShop: jest.fn(),
}));
jest.mock("../../apps/order-service/src/utils/withdrawal-commit", () => ({
  __esModule: true,
  commitWithdrawalRequest: jest.fn(async () => ({
    ok: false,
    reason: "key-conflict",
    attempts: 1,
  })),
  withdrawalRetryDelayMsFor: jest.fn(() => 0),
}));
jest.mock("@packages/utils/seller-payout-destinations", () => {
  const actual = jest.requireActual("@packages/utils/seller-payout-destinations");
  return {
    __esModule: true,
    ...actual,
    withdrawalAvailabilityRefusal: () => null,
  };
});

import prisma from "@packages/libs/prisma";
import {
  heldMinorForShop,
  readShopLedger,
  reservedRefundHoldMinorForShop,
} from "../../apps/order-service/src/utils/seller-ledger-write";
import { requestWithdrawal } from "../../apps/order-service/src/controllers/order/withdrawals";
import { commitWithdrawalRequest } from "../../apps/order-service/src/utils/withdrawal-commit";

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

describe("a key that collided with another shop's request", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (commitWithdrawalRequest as jest.Mock).mockResolvedValue({
      ok: false,
      reason: "key-conflict",
      attempts: 1,
    });
    (prisma.shops.findUnique as jest.Mock).mockResolvedValue({ id: "shop_1" });
    (prisma.seller_payout_methods.findFirst as jest.Mock).mockResolvedValue({
      id: "pm_1",
      type: "vodafone",
      identifierHash: "hash_5678",
      identifierLast4: "5678",
      payableAfter: new Date(Date.now() - 60 * 60 * 1000),
      archivedAt: null,
    });
    (prisma.withdrawal_requests.findUnique as jest.Mock).mockResolvedValue(null);
    (prisma.withdrawal_requests.findMany as jest.Mock).mockResolvedValue([]);
    (readShopLedger as jest.Mock).mockResolvedValue([
      {
        direction: "credit",
        entryType: "earning",
        amountMinor: 500_000,
        availableAt: new Date("2026-12-01T00:00:00Z"),
      },
    ]);
    (heldMinorForShop as jest.Mock).mockResolvedValue(0);
    (reservedRefundHoldMinorForShop as jest.Mock).mockResolvedValue(0);
  });

  it("is refused in the words a seller can act on, not with a NaN headroom", async () => {
    const res = response();
    await requestWithdrawal(
      {
        seller: { id: "seller_1" },
        body: { methodId: "pm_1", amountMinor: 50_000, idempotencyKey: "wd-key-0001" },
      },
      res,
      jest.fn(),
    );

    expect(commitWithdrawalRequest).toHaveBeenCalled();
    expect(res.statusCode).toBe(409);
    expect(res.body.message).toBe(
      "This request was not created and nothing was changed. Start it again from this page.",
    );
    expect(res.body.message).not.toMatch(/NaN/);
  });

  it("answers a request that arrived while another was in flight with a moment, not a lock", async () => {
    // The other outcome the commit can answer with. The seller is told the other request is
    // in progress and that this one was not started, and is sent to retry - the one place in
    // this file where retrying is the right advice, because the first request does finish.
    (commitWithdrawalRequest as jest.Mock).mockResolvedValue({
      ok: false,
      reason: "busy",
      attempts: 1,
    });

    const res = response();
    await requestWithdrawal(
      {
        seller: { id: "seller_1" },
        body: { methodId: "pm_1", amountMinor: 50_000, idempotencyKey: "wd-key-0002" },
      },
      res,
      jest.fn(),
    );

    expect(res.statusCode).toBe(409);
    expect(res.body.message).toBe(
      "Another withdrawal from this shop is in progress right now, so this one was not started and nothing was changed. Try again in a moment.",
    );
  });
});

// The pending rows are read raw now, so the raw member answers from the same stub each case
// already arms: one arming, two paths, and a case cannot pass by arming only the one the code
// stopped using. The rows come back in the database's shape, `_id` included.
beforeEach(() => {
  (prisma.withdrawal_requests.aggregateRaw as jest.Mock).mockImplementation(async () => {
    const rows = (await (prisma.withdrawal_requests.findMany as jest.Mock)()) ?? [];
    return rows.map((row: any, index: number) => ({
      _id: { $oid: `wd-${index}` },
      status: row.status ?? "pending",
      ...("amountMinor" in row ? { amountMinor: row.amountMinor } : {}),
    }));
  });
});
