// The money bug: the wallet's available figure subtracts every request that still means
// money going out (COUNTED_TOWARD_CAPS: pending and approved), while the request route
// summed only `status: "pending"`. Approval writes no ledger debit, so an approved request
// was invisible to the route's cap: a shop with 500.00 earned and a 400.00 request already
// approved could ask for another 200.00, and the second request would be written although
// only 100.00 was left.
//
// The case is written against a fake that filters the way the query asks - string status or
// { in: [...] } - so it bites the where clause itself. Put `status: "pending"` back and the
// fake returns nothing, the route sees the full 500.00 and answers 201.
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
  commitWithdrawalRequest: jest.fn(),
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

type RequestRow = { shopId: string; status: string; amountMinor: number };

// Answers the status filter it is given, and nothing else: the same rows are read by the
// route's cap sum (where.shopId) and by the per-recipient daily/monthly caps
// (where.methodIdentifierHash, which these rows do not carry).
const serveRequests = (rows: RequestRow[]) => {
  const wanted = (status: any): string[] | null => {
    if (!status) return null;
    if (typeof status === "string") return [status];
    if (Array.isArray(status?.in)) return status.in;
    return null;
  };
  // The route's pending figure is read raw now, so the raw member answers from the same rows and
  // the same status set: the shop id comes out of the pipeline's own match.
  (prisma.withdrawal_requests.aggregateRaw as jest.Mock).mockImplementation(async ({ pipeline }: any) => {
    const match = pipeline?.[0]?.$match ?? {};
    const shopId = (match.shopId?.$in ?? [])
      .map((value: any) => (value && typeof value === "object" ? value.$oid : value))[0];
    const allowed: string[] = match.status?.$in ?? [];
    return rows
      .filter((row) => row.shopId === shopId && allowed.includes(row.status))
      .map((row, index) => ({
        _id: { $oid: `wd-${index}` },
        status: row.status,
        amountMinor: row.amountMinor,
      }));
  });
  (prisma.withdrawal_requests.findMany as jest.Mock).mockImplementation(
    async ({ where }: any) => {
      if (!where?.shopId) return [];
      const allowed = wanted(where.status);
      return rows
        .filter(
          (row) =>
            row.shopId === where.shopId && (!allowed || allowed.includes(row.status)),
        )
        .map((row) => ({ amountMinor: row.amountMinor }));
    },
  );
};

const ask = async (amountMinor: number) => {
  const res = response();
  await requestWithdrawal(
    {
      seller: { id: "seller_1" },
      body: { methodId: "pm_1", amountMinor, idempotencyKey: "wd-key-0001" },
    },
    res,
    jest.fn(),
  );
  return res;
};

describe("the cap the request route enforces", () => {
  beforeEach(() => {
    jest.clearAllMocks();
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
    (commitWithdrawalRequest as jest.Mock).mockResolvedValue({
      ok: true,
      replay: false,
      row: {
        id: "wr_2",
        amountMinor: 200_000,
        currency: "EGP",
        methodType: "vodafone",
        methodMasked: "••••5678",
        status: "pending",
      },
    });
  });

  it("refuses the next request when an approved one already holds the money", async () => {
    serveRequests([{ shopId: "shop_1", status: "approved", amountMinor: 400_000 }]);

    const res = await ask(200_000);

    expect(res.statusCode).toBe(409);
    // 5000.00 earned, 4000.00 already approved: 1000.00 is what is left.
    expect(res.body.message).toBe("You can request up to 1,000.00 EGP right now.");
    expect(commitWithdrawalRequest).not.toHaveBeenCalled();
  });

  it("lets a request through that still fits under an approved one", async () => {
    // The same 4000.00 approved, asked for 900.00 of the 1000.00 left: a subtraction, not a
    // shop barred from withdrawing once anything is approved. The cap handed to the commit
    // is the gross headroom - the commit re-reads the pending total inside its transaction
    // and does the subtraction there, which is why this figure is the full 5000.00.
    serveRequests([{ shopId: "shop_1", status: "approved", amountMinor: 400_000 }]);

    const res = await ask(90_000);

    expect(res.statusCode).toBe(201);
    expect(commitWithdrawalRequest).toHaveBeenCalledWith(
      expect.objectContaining({ amountMinor: 90_000 }),
      "wd-key-0001",
      expect.objectContaining({ capMinor: 500_000 }),
    );
  });

  it("hands the commit the held figure, so a pair of requests cannot fit past the reserved refund", async () => {
    // 450.00 earned and available, 200.00 of it committed to a buyer's refund that has not
    // settled. The hold takes the reversal's own share, 180.00, so the decision is bounded
    // at 270.00. The cap handed to the commit has to be that same figure: the commit is what
    // enforces the cap when two requests are in flight, and a cap without the hold lets a
    // 270.00 and an 180.00 both commit against 270.00 of money. Put the hold back out of
    // headroomCapMinor and the capMinor below reads 450.00.
    (readShopLedger as jest.Mock).mockResolvedValue([
      {
        direction: "credit",
        entryType: "earning",
        amountMinor: 45_000,
        availableAt: new Date("2026-12-01T00:00:00Z"),
      },
    ]);
    (reservedRefundHoldMinorForShop as jest.Mock).mockResolvedValue(18_000);
    serveRequests([]);

    const res = await ask(27_000);

    expect(res.statusCode).toBe(201);
    expect(commitWithdrawalRequest).toHaveBeenCalledWith(
      expect.objectContaining({ amountMinor: 27_000 }),
      "wd-key-0001",
      expect.objectContaining({ capMinor: 27_000 }),
    );

    // One piastre more stops at the decision, at the figure the cap carries.
    const tooMuch = await ask(27_001);
    expect(tooMuch.statusCode).toBe(409);
    expect(tooMuch.body.message).toBe("You can request up to 270.00 EGP right now.");
    expect(commitWithdrawalRequest).toHaveBeenCalledTimes(1);
  });

  it("counts nothing for a request that no longer means money going out", async () => {
    // A failed or cancelled request is money the shop may ask for again; only pending and
    // approved hold the cap. A set wider than COUNTED_TOWARD_CAPS would refuse this.
    serveRequests([
      { shopId: "shop_1", status: "failed", amountMinor: 400_000 },
      { shopId: "shop_1", status: "cancelled", amountMinor: 400_000 },
    ]);

    const res = await ask(200_000);

    expect(res.statusCode).toBe(201);
  });
});
