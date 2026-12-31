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
  // Three days: a shop that set its own hold, so a payload carrying the default 7 is visibly wrong.
  releaseDelayDaysForShop: jest.fn(async () => 3),
}));
jest.mock("../../apps/order-service/src/utils/seller-ledger-malformed", () => ({
  __esModule: true,
  MALFORMED_ROW_SAMPLE: 0,
}));
// `./shared` constructs a Stripe client at import time, which is not what this case is about.
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  __esModule: true,
  logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { getSellerWallet } from "../../apps/order-service/src/controllers/order/wallet";
import { releaseDelayDaysForShop } from "../../apps/order-service/src/utils/seller-ledger-write";

const callWallet = async () => {
  const json = jest.fn();
  const res: any = { status: jest.fn(() => ({ json })) };
  await getSellerWallet({ seller: { id: "seller-1" } } as any, res, jest.fn());
  expect(json).toHaveBeenCalledTimes(1);
  return json.mock.calls[0][0];
};

beforeEach(() => {
  (releaseDelayDaysForShop as jest.Mock).mockClear();
});

it("answers the wallet with the shop's own release delay", async () => {
  const body = await callWallet();

  expect(body.wallet.releaseDelayDays).toBe(3);
  expect(typeof body.wallet.releaseDelayDays).toBe("number");
  // Read for the shop the request was for, so a second shop's hold cannot be the one that ships.
  expect(releaseDelayDaysForShop).toHaveBeenCalledWith("shop-1");
});
