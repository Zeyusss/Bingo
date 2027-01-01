// The queue handler itself, not its pure helpers: every pure case for the age line passed
// while the handler never selected methodId and never produced the methods it was handed.
// The fakes here answer by `select` and by `id in`, so a field the handler forgets to select
// is absent from the row, which is what the real client does. No mongod runs here: this
// covers the wiring, and a real-database read is a separate check.
const pending = {
  id: "w1",
  shopId: "shop1",
  sellerId: "sel1",
  amountMinor: 45000,
  currency: "EGP",
  methodId: "m1",
  methodType: "vodafone",
  methodMasked: "0106 **** 4750",
  status: "pending",
  requestedAt: new Date("2026-12-14T09:00:00.000Z"),
  decidedAt: null,
  decidedBy: null,
  decisionNote: null,
  payoutReference: null,
  settlementExpectation: null,
};
const method = { id: "m1", createdAt: new Date("2026-12-14T08:00:00.000Z"), identifierHash: "h" };

const pick = (row: Record<string, any>, select?: Record<string, boolean>) =>
  select ? Object.fromEntries(Object.keys(select).filter((k) => select[k]).map((k) => [k, row[k]])) : row;

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    withdrawal_requests: {
      findMany: jest.fn(async (args: any) => [pick(pending, args.select)]),
      // The queue asks how many requests wait on a retired rail, over the whole table.
      count: jest.fn(async () => 0),
    },
    shops: { findMany: jest.fn(async (args: any) => [pick({ id: "shop1", name: "Nour Crafts" }, args.select)]) },
    sellers: { findMany: jest.fn(async (args: any) => [pick({ id: "sel1", name: "Nour" }, args.select)]) },
    seller_payout_methods: {
      findMany: jest.fn(async (args: any) =>
        [method].filter((m) => args.where.id.in.includes(m.id)).map((m) => pick(m, args.select)),
      ),
    },
  },
}));
jest.mock("../../apps/order-service/src/utils/shop-wallet-figures", () => ({
  shopWalletFigures: jest.fn(async () => ({
    availableMinor: 12000,
    owedMinor: 0,
    heldMinor: 0,
    pendingRequestMinor: 45000,
    refundReservedMinor: 0,
  })),
}));
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  __esModule: true,
  logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { adminWithdrawalQueue } from "../../apps/order-service/src/controllers/order/withdrawals";

it("returns a row with a real available figure and the date its destination was added", async () => {
  const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  const next = jest.fn();
  await adminWithdrawalQueue({}, res, next);
  expect(next).not.toHaveBeenCalled();
  const body = res.json.mock.calls[0][0];
  expect(body.withdrawals).toHaveLength(1);
  expect(body.withdrawals[0].availableMinor).toBe(12000);
  expect(body.withdrawals[0].destinationAddedAt).toEqual(method.createdAt);
  // The age is the row's, not the destination's identity: the id used to join it and the
  // identifier hash the method row carries never leave the handler.
  expect("methodId" in body.withdrawals[0]).toBe(false);
  expect(JSON.stringify(body)).not.toContain("m1");
  expect(JSON.stringify(body)).not.toContain("identifierHash");
});

it("reads only the id, the creation date, the account name and the check state", async () => {
  const prismaMock: any = jest.requireMock("@packages/libs/prisma").default;
  const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  await adminWithdrawalQueue({}, res, jest.fn());
  const args = prismaMock.seller_payout_methods.findMany.mock.calls.at(-1)[0];
  // The facts the queue needs about a destination, and nothing that opens a value: the name on the
  // account is what the admin compares the seller's identity against, the check state is whether that
  // has been done, and the identifier itself is never selected. `payableAfter` is the hold's date - a
  // request on a destination that is still cooling cannot be committed, so an operator looking at a
  // queue that is not moving needs to see that it is the destination and when it opens.
  expect(args.select).toEqual({
    id: true,
    createdAt: true,
    holderName: true,
    verifiedStatus: true,
    payableAfter: true,
  });
});
