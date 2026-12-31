// The contract pin, which is a different thing from the refusal case in
// wallet-figures-refusal-reaches-the-wire.spec.ts.
//
// `pendingReleaseMinor` is computed inside `walletBalanceOf` from the ledger rows, so a working
// server cannot omit it - there is no read that can fail to produce it. What this pins is that the
// wallet response keeps carrying it as a number, so a change that drops the field from the
// response reds a case at the endpoint instead of only appearing as a refusal on the seller's
// screen. It is not proof that the unread path is covered; the page cases are.
// Any model, any method: the wallet reads a shop, the requests and the ledger, and a hand-listed
// set of models goes stale the moment the controller reads one more. Every read answers empty,
// except the shop, which has to exist for the handler to get past its 404.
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
  releaseDelayDaysForShop: jest.fn(async () => 7),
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
// `./shared` constructs a Stripe client at import time, which is not what this case is about.
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  __esModule: true,
  logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { getSellerWallet } from "../../apps/order-service/src/controllers/order/wallet";

it("answers the wallet with pendingReleaseMinor as a number", async () => {
  const json = jest.fn();
  const res: any = { status: jest.fn(() => ({ json })) };

  await getSellerWallet({ seller: { id: "seller-1" } } as any, res, jest.fn());

  expect(json).toHaveBeenCalledTimes(1);
  const body = json.mock.calls[0][0];
  expect(typeof body.wallet.pendingReleaseMinor).toBe("number");
  expect(Number.isFinite(body.wallet.pendingReleaseMinor)).toBe(true);
});
