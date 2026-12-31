// The admin hears about a request once, when it is written, and never twice.
//
// A replay is the same request arriving again: the seller's client retried, or the commit found
// the row already written by a request that raced it. Announcing it a second time tells an
// admin to act on something they have already been told about. That property used to be pinned
// by reading the source for the order of two lines, which a mutation that moved the notice above
// the replay branch left green - a reading of the file is not a check of the behaviour. These
// cases drive the route instead: one create writes one notice, and both ways a replay can
// happen write none.
//
// The seller flow is closed on this branch (`WITHDRAWALS_OPEN` is false), so the package is
// opened for these cases only. What is under test is what happens after a request is written,
// not whether sellers may ask for one today.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    shops: { findUnique: jest.fn() },
    sellers: { findUnique: jest.fn(async () => ({ name: "Zeyad Ali" })) },
    seller_payout_methods: { findFirst: jest.fn() },
    withdrawal_requests: {
      findUnique: jest.fn(),
      findMany: jest.fn(async () => []),
      // The pending rows are read raw now; a typed filter on `shopId` cannot ask an
      // `@db.ObjectId` column for the plain string it also holds.
      aggregateRaw: jest.fn(async () => []),
      create: jest.fn(),
    },
    withdrawal_holds: { create: jest.fn() },
    notifications: { create: jest.fn(async ({ data }: any) => data) },
    $transaction: jest.fn(),
  },
}));
jest.mock("@packages/utils/seller-payout-destinations", () => {
  const actual = jest.requireActual("@packages/utils/seller-payout-destinations");
  return {
    ...actual,
    // The seller flow is closed on this branch, and its default is evaluated inside that
    // module, so the gate is opened here rather than pretended away: these cases are about
    // what is written once a request is accepted, not about whether one can be asked for.
    withdrawalAvailabilityRefusal: jest.fn(() => null),
  };
});
jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
  readShopLedger: jest.fn(async () => [
    {
      direction: "credit",
      entryType: "earning",
      amountMinor: 500_000,
      availableAt: new Date("2026-12-01T00:00:00Z"),
    },
  ]),
  heldMinorForShop: jest.fn(async () => 0),
  reservedRefundHoldMinorForShop: jest.fn(async () => 0),
}));
jest.mock("../../apps/order-service/src/utils/withdrawal-commit", () => ({
  commitWithdrawalRequest: jest.fn(),
}));
jest.mock("@packages/libs/notify/admins", () => ({
  adminRecipient: jest.fn(async () => ({ id: "admin_1" })),
}));

import prisma from "@packages/libs/prisma";
import { requestWithdrawal } from "../../apps/order-service/src/controllers/order/withdrawals";
import { commitWithdrawalRequest } from "../../apps/order-service/src/utils/withdrawal-commit";

const AMOUNT_MINOR = 50_000;

const destination = () => ({
  id: "pm_1",
  type: "vodafone",
  masked: "Vodafone ****5678",
  identifierHash: "hash_5678",
  identifierLast4: "5678",
  // Past its cooling period: these cases are about what is written after the request.
  payableAfter: new Date(Date.now() - 60 * 60 * 1000),
  archivedAt: null,
  verifiedStatus: "verified",
});

const row = (over: Record<string, any> = {}) => ({
  id: "wd_1",
  shopId: "shop_1",
  sellerId: "seller_1",
  amountMinor: AMOUNT_MINOR,
  currency: "EGP",
  methodId: "pm_1",
  methodType: "vodafone",
  methodMasked: "Vodafone ****5678",
  status: "pending",
  requestedAt: new Date("2026-12-10T12:00:00Z"),
  ...over,
});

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

const ask = async () => {
  const res = response();
  await requestWithdrawal(
    {
      seller: { id: "seller_1" },
      body: { methodId: "pm_1", amountMinor: AMOUNT_MINOR, idempotencyKey: "wd-key-0001" },
    },
    res,
    jest.fn(),
  );
  return res;
};

const notices = () => (prisma.notifications.create as jest.Mock).mock.calls;

beforeEach(() => {
  jest.clearAllMocks();
  (prisma.shops.findUnique as jest.Mock).mockResolvedValue({ id: "shop_1" });
  (prisma.seller_payout_methods.findFirst as jest.Mock).mockResolvedValue(destination());
  (prisma.withdrawal_requests.findUnique as jest.Mock).mockResolvedValue(null);
  (prisma.withdrawal_requests.findMany as jest.Mock).mockResolvedValue([]);
});

describe("the admin notice and a request that arrives twice", () => {
  it("tells the admin once when the request is written", async () => {
    (commitWithdrawalRequest as jest.Mock).mockResolvedValue({
      ok: true,
      replay: false,
      row: row(),
      attempts: 1,
    });

    const res = await ask();

    expect(res.statusCode).toBe(201);
    expect(notices()).toHaveLength(1);
    const { data } = notices()[0][0];
    expect(data.receiverId).toBe("admin_1");
    expect(data.redirect_link).toBe("/dashboard/withdrawals");
    expect(data.message).toContain("Nothing has been sent");
  });

  // The notice on these responses is the account's state, and it is the request route's own
  // sentence - the page prints a different one, because only this route has just written the
  // request the last clause talks about. Nothing pinned that sentence before: the page's copy
  // could drift and both suites stayed green.
  it("returns the account's state beside the request it just wrote, in the route's own words", async () => {
    (prisma.seller_payout_methods.findFirst as jest.Mock).mockResolvedValue({
      ...destination(),
      verifiedStatus: "pending",
    });
    (commitWithdrawalRequest as jest.Mock).mockResolvedValue({
      ok: true,
      replay: false,
      row: row(),
      attempts: 1,
    });

    const res = await ask();

    expect(res.statusCode).toBe(201);
    expect(res.body.notice).toBe(
      "This account has not been checked yet. The platform checks the name on the account " +
        "before it sends money, so a payout to it waits until that check is recorded. Nothing " +
        "is lost: your request is in the queue.",
    );
  });

  it("says nothing when the same key comes back naming the same request", async () => {
    // The read before the decision finds the row: this is a retry, and the admin was told
    // about the row when it was written.
    (prisma.withdrawal_requests.findUnique as jest.Mock).mockResolvedValue(row());

    const res = await ask();

    expect(res.statusCode).toBe(200);
    expect(res.body.replay).toBe(true);
    expect(commitWithdrawalRequest).not.toHaveBeenCalled();
    expect(notices()).toHaveLength(0);
  });

  it("says nothing when the commit finds the row already written", async () => {
    // The second way a replay happens: another request for this shop wrote the row between
    // this one's read and its write, so the commit answers with the row that exists.
    (commitWithdrawalRequest as jest.Mock).mockResolvedValue({
      ok: true,
      replay: true,
      row: row(),
      attempts: 1,
    });

    const res = await ask();

    expect(res.statusCode).toBe(200);
    expect(res.body.replay).toBe(true);
    expect(notices()).toHaveLength(0);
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
