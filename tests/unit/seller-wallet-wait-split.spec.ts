// Row 1220: "waiting on us" is two waits, and the caps figure does not move.
//
// The seller's card said "Requests we have not decided yet" over a sum taken from
// COUNTED_TOWARD_CAPS, which is pending AND approved. The predicate is not wrong - it is the
// headroom question the rail asks at send time - but it is not the seller's question, and an
// approved request nobody had paid yet was printed under a caption saying no decision had been
// made. The split lives in the figure, so every reader gets the same two waits, and the cap sum
// stays the same number it has always been.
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
import {
  COUNTED_TOWARD_CAPS,
  WITHDRAWAL_STATUSES,
  WITHDRAWAL_WAIT,
  withdrawalWaitSplitOf,
} from "@packages/utils/seller-withdrawal";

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
  (reservedRefundHoldMinorForShop as jest.Mock).mockResolvedValue(0);
  (paidDirectlyToSellerMinor as jest.Mock).mockResolvedValue(0);
  (unattributedMinorForShop as jest.Mock).mockResolvedValue({ minor: 0, count: 0, orderIds: [] });
  (feeUnknownForShop as jest.Mock).mockResolvedValue({ count: 0, orderIds: [] });
  (discountMinorForShop as jest.Mock).mockResolvedValue(0);
});

describe("the wait split", () => {
  it("puts a pending request in one wait and an approved one in the other", () => {
    const split = withdrawalWaitSplitOf([
      { status: "pending", amountMinor: 100_000 },
      { status: "approved", amountMinor: 50_000 },
    ]);

    expect(split.awaitingDecisionMinor).toBe(100_000);
    expect(split.awaitingPaymentMinor).toBe(50_000);
    // The cap figure is the sum of both, exactly as before the split existed.
    expect(split.countedTowardCapsMinor).toBe(150_000);
  });

  // The guard for the second-order problem: status is a free string with six states named only
  // in a schema comment, so a seventh would fall into this figure by accident. WITHDRAWAL_WAIT
  // is a total Record over WithdrawalStatus and this case reads every status the caps count, so
  // a status added to COUNTED_TOWARD_CAPS without being placed in a wait fails here as well as
  // at the typechecker.
  it("places every status the caps count in exactly one wait, and the waits add up", () => {
    expect([...COUNTED_TOWARD_CAPS]).toEqual(["pending", "approved"]);
    for (const status of COUNTED_TOWARD_CAPS) {
      const wait = WITHDRAWAL_WAIT[status];
      expect(wait === "awaiting_decision" || wait === "awaiting_payment").toBe(true);
      const split = withdrawalWaitSplitOf([{ status, amountMinor: 7_000 }]);
      expect(split.awaitingDecisionMinor + split.awaitingPaymentMinor).toBe(
        split.countedTowardCapsMinor,
      );
      expect(split.countedTowardCapsMinor).toBe(7_000);
    }
    // Every status has an entry, so none can be undefined and silently uncounted.
    for (const status of WITHDRAWAL_STATUSES) {
      expect(WITHDRAWAL_WAIT[status]).toBeTruthy();
    }
  });

  it("counts a closed request as neither wait", () => {
    // The query filters to COUNTED_TOWARD_CAPS, so these never reach the helper in practice.
    // What this pins is that a closed row can never be reported as something outstanding.
    for (const status of ["declined", "cancelled", "paid", "failed"]) {
      const split = withdrawalWaitSplitOf([{ status, amountMinor: 100_000 }]);
      expect(split.awaitingDecisionMinor).toBe(0);
      expect(split.awaitingPaymentMinor).toBe(0);
    }
  });

  it("leaves out the request the pay path is paying, and only that one", () => {
    const split = withdrawalWaitSplitOf(
      [
        { id: "w1", status: "approved", amountMinor: 60_000 },
        { id: "w2", status: "pending", amountMinor: 40_000 },
      ],
      { excludeRequestId: "w1" },
    );

    expect(split.countedTowardCapsMinor).toBe(40_000);
    expect(split.awaitingPaymentMinor).toBe(0);
    expect(split.awaitingDecisionMinor).toBe(40_000);
  });
});

describe("the seller's wallet body", () => {
  it("sends the two waits beside the cap figure, and the cap figure is unchanged", async () => {
    db.withdrawal_requests.findMany.mockResolvedValue([
      { status: "pending", amountMinor: 100_000 },
      { status: "approved", amountMinor: 50_000 },
    ]);
    const res = response();

    await getSellerWallet({ seller: { id: "seller_1" } }, res, jest.fn());

    expect(res.statusCode).toBe(200);
    // The number the balance subtracts and the request route refuses against: the same sum it
    // was before the split, so what this seller can ask for has not moved by a piaster.
    expect(res.body.wallet.pendingRequestMinor).toBe(150_000);
    expect(res.body.wallet.availableMinor).toBe(350_000);
    // The two waits the screen prints, which add up to that same number.
    expect(res.body.wallet.awaitingDecisionMinor).toBe(100_000);
    expect(res.body.wallet.awaitingPaymentMinor).toBe(50_000);
    expect(
      res.body.wallet.awaitingDecisionMinor + res.body.wallet.awaitingPaymentMinor,
    ).toBe(res.body.wallet.pendingRequestMinor);
    // Read in the statuses the caps count, and now with the status selected: the split cannot
    // be computed from an amount alone.
    // The read is raw now: the shop in both id forms, and the statuses the caps count.
    const match = (db.withdrawal_requests.aggregateRaw as jest.Mock).mock.calls[0][0].pipeline[0].$match;
    expect(match).toEqual({
      shopId: { $in: [{ $oid: "shop_1" }, "shop_1"] },
      status: { $in: ["pending", "approved"] },
    });
  });

  it("reports nothing outstanding when the only request is already paid", async () => {
    // A paid request is not in COUNTED_TOWARD_CAPS, so the query cannot return it; the case
    // pins that the two waits stay at zero and the balance is whole.
    const res = response();
    await getSellerWallet({ seller: { id: "seller_1" } }, res, jest.fn());

    expect(res.body.wallet.awaitingDecisionMinor).toBe(0);
    expect(res.body.wallet.awaitingPaymentMinor).toBe(0);
    expect(res.body.wallet.pendingRequestMinor).toBe(0);
    expect(res.body.wallet.availableMinor).toBe(500_000);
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
