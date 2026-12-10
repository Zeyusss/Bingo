// The retired-rail read on the admin queue.
//
// `stripe_connect` was retired on 8 Dec 2026: a new request on it is refused, and an
// existing one is read by nothing - not the decide path, not the seller's list, not the pay
// path, not the notifications. So the row waits at approved with no rail behind it. The
// marker on the screen needs rows, but the way to FIND them has to be a server read: a
// filter over the hundred rows the page was given can only find the rows an admin can
// already see, and the rows this exists for are the ones nobody scrolls to.
//
// The count is over the whole waiting queue for the same reason, and it is what lets the
// screen say "three" when none of the three is on the page.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    withdrawal_requests: {
      findMany: jest.fn(async () => []),
      count: jest.fn(async () => 3),
    },
    shops: { findMany: jest.fn(async () => []) },
    sellers: { findMany: jest.fn(async () => []) },
    seller_payout_methods: { findMany: jest.fn(async () => []) },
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
import { RETIRED_DESTINATION_TYPES } from "@packages/utils/seller-payout-retired";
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
  db.withdrawal_requests.findMany.mockImplementation(async () => []);
  db.withdrawal_requests.count.mockImplementation(async () => 3);
});

describe("finding the requests on a retired rail", () => {
  it("counts them over the whole waiting queue, not the page", async () => {
    const { res, next } = await run();

    expect(next).not.toHaveBeenCalled();
    const body = res.json.mock.calls[0][0];
    expect(body.retiredRail).toEqual({ count: 3, types: [...RETIRED_DESTINATION_TYPES] });
    // The page itself is empty in this double, so a count read off the rows would be zero:
    // the number is the queue's, which is the whole point of it.
    expect(body.withdrawals).toEqual([]);
    expect(db.withdrawal_requests.count.mock.calls.at(-1)[0].where).toEqual({
      status: { in: ["pending", "approved"] },
      methodType: { in: [...RETIRED_DESTINATION_TYPES] },
    });
  });

  it("counts exactly the rows the list shows, including a status nobody has classified", async () => {
    // The badge sits above the list and says how many rows are waiting on a retired rail.
    // If the two read different status sets it lies about the queue it labels: a row in a
    // state nobody enumerated - "processing", a state added to the table later - would be
    // counted by one and hidden by the other. The two clauses are compared as predicates
    // over every state the table can hold plus one it cannot, so a count built on a
    // different set from the list's fails here rather than in front of an admin.
    const { args } = await run({ rail: "retired" });
    const listWhere = args.where;
    const countWhere = db.withdrawal_requests.count.mock.calls.at(-1)[0].where;

    const statusMatches = (clause: any, status: string) => {
      const set = clause?.status;
      if (!set) throw new Error("the clause states no status set at all");
      if (Array.isArray(set.in)) return set.in.includes(status);
      if (Array.isArray(set.notIn)) return !set.notIn.includes(status);
      throw new Error(`the clause states a status set this case cannot read: ${JSON.stringify(set)}`);
    };

    const statuses = ["pending", "approved", "declined", "cancelled", "paid", "failed", "processing"];
    for (const status of statuses) {
      expect({ status, counted: statusMatches(countWhere, status) }).toEqual({
        status,
        counted: statusMatches(listWhere, status),
      });
    }
    // And the state the guard's own exemption is about is the one that decides it.
    expect(statusMatches(countWhere, "processing")).toBe(statusMatches(listWhere, "processing"));
  });

  it("adds the rail to the waiting queue's own filter when asked", async () => {
    const { args } = await run({ rail: "retired" });

    expect(args.where).toEqual({
      status: { in: ["pending", "approved"] },
      methodType: { in: [...RETIRED_DESTINATION_TYPES] },
    });
    // Still the oldest first, and still the same cap: the filter narrows the queue, it does
    // not change how the queue is read.
    expect(args.orderBy).toEqual({ requestedAt: "asc" });
    expect(args.take).toBe(101);
  });

  it("leaves the default read alone", async () => {
    // The read a caller that sends nothing gets must not change: no methodType in the where.
    const { args } = await run();
    expect(args.where).toEqual({ status: { in: ["pending", "approved"] } });
  });

  it("refuses the filter on the settled queue, where nothing is waiting on a rail", async () => {
    const { res, next } = await run({ status: "paid", rail: "retired" });

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
    expect(String(res.json.mock.calls[0][0].message ?? res.json.mock.calls[0][0])).toMatch(/waiting queue/);
    expect(db.withdrawal_requests.findMany).not.toHaveBeenCalled();
  });

  it("refuses a rail it does not know", async () => {
    const { res } = await run({ rail: "bogus" });

    expect(res.status).toHaveBeenCalledWith(400);
    expect(db.withdrawal_requests.findMany).not.toHaveBeenCalled();
  });

  it("says nothing about a rail on the settled queue", async () => {
    const { res } = await run({ status: "paid" });
    expect(res.json.mock.calls[0][0].retiredRail).toBeNull();
    expect(db.withdrawal_requests.count).not.toHaveBeenCalled();
  });
});
