// The admin queue read two statuses and only two: pending and approved. A request that was
// paid left both, so the one question a settled payout has to answer - what was sent, when,
// and under which reference - had no screen that could ask it. These cases are the read that
// answers it, and the default arm is here too, because the fix must not change what the
// waiting queue returns.
//
// The fakes answer by `select`, so a field the handler forgets to select is absent from the
// row exactly as the real client would leave it.
const paidRow = {
  id: "w9",
  shopId: "shop1",
  sellerId: "sel1",
  amountMinor: 45000,
  currency: "EGP",
  methodId: "m1",
  methodType: "vodafone",
  methodMasked: "0106 **** 4750",
  status: "paid",
  requestedAt: new Date("2026-12-10T09:00:00.000Z"),
  decidedAt: new Date("2026-12-11T09:00:00.000Z"),
  decidedBy: "admin-1",
  decisionNote: null,
  settlementExpectation: "within one business day",
  settledMinor: 44500,
  settledAt: new Date("2026-12-12T15:30:00.000Z"),
  payoutReference: "TRX-8891",
};
const waitingRow = {
  ...paidRow,
  id: "w1",
  status: "approved",
  settledMinor: null,
  settledAt: null,
  payoutReference: null,
};
const method = { id: "m1", createdAt: new Date("2026-12-01T08:00:00.000Z"), holderName: "Nour", verifiedStatus: "verified" };

const pick = (row: Record<string, any>, select?: Record<string, boolean>) =>
  select ? Object.fromEntries(Object.keys(select).filter((k) => select[k]).map((k) => [k, row[k]])) : row;

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    withdrawal_requests: {
      findMany: jest.fn(async (args: any) => [pick(paidRow, args.select)]),
      // The queue counts the requests waiting on a retired rail over the whole table, not
      // over the page it returns, so the handler asks this and the double answers it.
      count: jest.fn(async () => 0),
    },
    shops: { findMany: jest.fn(async (args: any) => [pick({ id: "shop1", name: "Nour Crafts" }, args.select)]) },
    sellers: { findMany: jest.fn(async (args: any) => [pick({ id: "sel1", name: "Nour" }, args.select)]) },
    seller_payout_methods: { findMany: jest.fn(async (args: any) => [pick(method, args.select)]) },
    // The queue names the admin who decided a request and the one who paid it, in one batched read.
    // The rows here carry no admin id, so the read is not reached; the member has to exist or the
    // handler throws on a queue these cases are not about.
    users: { findMany: jest.fn(async () => []) },
  },
}));
jest.mock("../../apps/order-service/src/utils/shop-wallet-figures", () => ({
  shopWalletFigures: jest.fn(async () => ({
    availableMinor: 0,
    owedMinor: 0,
    heldMinor: 0,
    pendingRequestMinor: 0,
    refundReservedMinor: 0,
  })),
}));
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  __esModule: true,
  logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import prisma from "@packages/libs/prisma";
import { adminWithdrawalQueue } from "../../apps/order-service/src/controllers/order/withdrawals";

const db = prisma as any;
const makeRes = () => {
  const res: any = { statusCode: null };
  res.status = jest.fn((code: number) => {
    res.statusCode = code;
    return res;
  });
  res.json = jest.fn().mockReturnValue(res);
  return res;
};
const run = async (query: Record<string, any> = {}) => {
  const res = makeRes();
  const next = jest.fn();
  await adminWithdrawalQueue({ query }, res, next);
  return { res, next, args: db.withdrawal_requests.findMany.mock.calls.at(-1)?.[0] };
};

beforeEach(() => {
  jest.clearAllMocks();
  db.withdrawal_requests.findMany.mockImplementation(async (args: any) => [pick(paidRow, args.select)]);
});

describe("the admin withdrawal queue and the rows that already settled", () => {
  it("still reads the waiting queue when nothing names a scope", async () => {
    const { res, next, args } = await run();

    expect(next).not.toHaveBeenCalled();
    expect(args.where).toEqual({ status: { in: ["pending", "approved"] } });
    expect(args.orderBy).toEqual({ requestedAt: "asc" });
    expect(args.take).toBe(101);
    expect(res.json.mock.calls[0][0].scope).toBe("waiting");
  });

  it("answers the paid scope with settled rows, newest first, under the same cap", async () => {
    const { res, next, args } = await run({ status: "paid" });

    expect(next).not.toHaveBeenCalled();
    expect(args.where).toEqual({ status: "paid" });
    // Newest settlement first: the row an admin is matching against a bank line is the one
    // that just went out, not the oldest one on the page.
    expect(args.orderBy).toEqual({ settledAt: "desc" });
    expect(args.take).toBe(101);
    expect(res.json.mock.calls[0][0].scope).toBe("paid");
  });

  it("carries the figure that was paid, when, and the reference on the row", async () => {
    const { res } = await run({ status: "paid" });
    const [row] = res.json.mock.calls[0][0].withdrawals;

    // Read off the row the query returned, through the handler's own select: a settled figure
    // and a date that are not selected are absent, and the screen has nothing to print.
    expect(row.settledMinor).toBe(44500);
    expect(row.settledAt).toEqual(paidRow.settledAt);
    expect(row.payoutReference).toBe("TRX-8891");
    expect(row.status).toBe("paid");
  });

  it("refuses a scope it does not have instead of falling back to the waiting queue", async () => {
    const { res, next } = await run({ status: "settled" });

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(400);
    // No read at all: a scope nobody defined must not answer with rows from a different queue.
    expect(db.withdrawal_requests.findMany).not.toHaveBeenCalled();
    expect(String(res.json.mock.calls[0][0]?.message ?? "")).toContain("Unknown queue scope");
  });

  it("leaves a waiting row with nothing settled to print", async () => {
    db.withdrawal_requests.findMany.mockImplementation(async (args: any) => [pick(waitingRow, args.select)]);
    const { res } = await run();
    const [row] = res.json.mock.calls[0][0].withdrawals;

    // The settled line is drawn from these three; on a waiting row they are null, so the
    // screen has no figure, no date and no reference to put in it.
    expect(row.settledAt).toBeNull();
    expect(row.settledMinor).toBeNull();
    expect(row.payoutReference).toBeNull();
  });
});
