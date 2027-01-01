// The wallet payload carries this shop's release delay, which is what the dashboard's money card
// prints when it says when the balance becomes withdrawable.
//
// The card used to print the platform default over the payload, so a shop with a longer or shorter
// hold read someone else's term. The fix reads the term from the endpoint the dashboard already
// calls; this pins that the endpoint sends the shop's own value, read through the helper the ledger
// plans with, rather than the default it falls back to when a shop has none set.
jest.mock("@packages/libs/prisma", () => {
  const model = {
    findMany: jest.fn(async () => []),
    // Every read answers empty, and the raw one is a read like any other: a model without this
    // member is a TypeError on the wallet route, not an empty answer.
    aggregateRaw: jest.fn(async () => []),
    findFirst: jest.fn(async () => null),
    findUnique: jest.fn(async () => ({ id: "shop-1" })),
    count: jest.fn(async () => 0),
    aggregate: jest.fn(async () => ({})),
  };
  return { __esModule: true, default: new Proxy({}, { get: () => model }) };
});
jest.mock("../../apps/order-service/src/utils/seller-ledger-gap", () => ({
  __esModule: true,
  readShopLedgerWithGaps: jest.fn(async () => ({
    rows: [],
    unreadable: [],
    gap: { count: 0, ids: [] },
  })),
}));
jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
  __esModule: true,
  heldMinorForShop: jest.fn(async () => 0),
  reservedRefundHoldMinorForShop: jest.fn(async () => 0),
  paidDirectlyToSellerMinor: jest.fn(async () => ({ minor: 0, count: 0 })),
  unattributedMinorForShop: jest.fn(async () => ({ minor: 0, count: 0 })),
  feeUnknownForShop: jest.fn(async () => ({ minor: 0, count: 0 })),
  discountMinorForShop: jest.fn(async () => 0),
  syncSellerLedgerForOrder: jest.fn(async () => ({})),
}));
jest.mock("../../apps/order-service/src/utils/seller-ledger-malformed", () => ({
  __esModule: true,
  MALFORMED_ROW_SAMPLE: 0,
}));
// The terms the ledger plans with, doubled: this case is about what the payload carries, and the
// ladder's own arithmetic is proved in trust-ladder-arithmetic.spec.ts.
jest.mock("@packages/libs/seller-trust", () => ({
  __esModule: true,
  releaseTermsForShop: jest.fn(),
}));
// `./shared` constructs a Stripe client at import time, which is not what this case is about.
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  __esModule: true,
  logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { getSellerWallet } from "../../apps/order-service/src/controllers/order/wallet";
import { releaseTermsForShop } from "@packages/libs/seller-trust";

const callWallet = async () => {
  const json = jest.fn();
  const res: any = { status: jest.fn(() => ({ json })) };
  await getSellerWallet({ seller: { id: "seller-1" } } as any, res, jest.fn());
  expect(json).toHaveBeenCalledTimes(1);
  return json.mock.calls[0][0];
};

const terms = (over: Record<string, unknown> = {}) => ({
  days: 3,
  rung: "override",
  facts: null,
  thresholds: { minDeliveredOrders: 20, maxCaseRateBps: 300, minAccountAgeDays: 90, releaseBufferDays: 3 },
  shortfall: [],
  ...over,
});

beforeEach(() => {
  (releaseTermsForShop as jest.Mock).mockReset();
  (releaseTermsForShop as jest.Mock).mockResolvedValue(terms());
});

it("answers the wallet with the shop's own release delay", async () => {
  const body = await callWallet();

  expect(body.wallet.releaseDelayDays).toBe(3);
  expect(typeof body.wallet.releaseDelayDays).toBe("number");
  // Read for the shop the request was for, so a second shop's hold cannot be the one that ships.
  expect(releaseTermsForShop).toHaveBeenCalledWith("shop-1");
});

it("says which rung decided the wait, and that the clock starts at the sale", async () => {
  // The number alone cannot tell a seller whether the marketplace picked it or their record earned
  // it, and "7 days" without a clock is the rule this cut replaces: the wait runs from the SALE.
  (releaseTermsForShop as jest.Mock).mockResolvedValue(terms({ days: 2, rung: "established" }));

  const body = await callWallet();

  expect(body.wallet.releaseDelayDays).toBe(2);
  expect(body.wallet.releaseRung).toBe("established");
  expect(body.wallet.releaseCountsFrom).toBe("sale");
});

it("carries what the seller is still short of, as the sentences the ladder computed", async () => {
  (releaseTermsForShop as jest.Mock).mockResolvedValue(
    terms({
      days: 14,
      rung: "new",
      facts: {
        deliveredOrders: 14,
        deliveredInWindow: 14,
        casesInWindow: 0,
        caseRateBps: 0,
        accountAgeDays: 120,
      },
      shortfall: ["6 more delivered orders"],
    }),
  );

  const body = await callWallet();

  expect(body.wallet.releaseRung).toBe("new");
  expect(body.wallet.releaseShortfall).toEqual(["6 more delivered orders"]);
  // The floor the delivery puts under the sale clock, from the same read, so the sentence can name
  // the number an admin set rather than a constant.
  expect(body.wallet.releaseBufferDays).toBe(3);
});

it("sends no shortfall to a shop already on the fast rung", async () => {
  (releaseTermsForShop as jest.Mock).mockResolvedValue(terms({ days: 2, rung: "established", shortfall: [] }));

  const body = await callWallet();

  // An empty list is the answer, not an absent field: a screen that received nothing would have to
  // guess whether the seller is on the fast rung or the read did not answer.
  expect(body.wallet.releaseShortfall).toEqual([]);
});
