// What the queue's hand settle records about the money, and what it refuses to pay.
//
// Row 1303: the route wrote the status, the ledger debit and the buyer's notice, and left
// `refundSettledMinor` where it was, so an order the platform had paid cash out on still
// read as having had nothing settled, with no stamp of when.
//
// Row 1444: the payout is priced from a read taken before the provider probe, and the
// write's only guard was the status. A partial refund that lands in that window raises the
// marker and leaves the status alone, so the payout went out at the older, higher price.
//
// The write's filter is evaluated here against a row store instead of being asserted as a
// shape, because the guard is a behaviour: a row that moved must refuse, and the only way
// to show that is to move it.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("node-cron", () => ({
  __esModule: true,
  default: { schedule: jest.fn(() => ({ stop: jest.fn(), start: jest.fn() })) },
}));

const mockRedis = { get: jest.fn(), set: jest.fn(), del: jest.fn(), ttl: jest.fn() };
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: mockRedis }));

jest.mock("@packages/libs/prisma", () => {
  const client: any = {
    orders: {
      findMany: jest.fn(),
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      updateMany: jest.fn(),
      update: jest.fn(),
      count: jest.fn(),
    },
    users: { findUnique: jest.fn(), findFirst: jest.fn() },
    shops: { findMany: jest.fn(), findUnique: jest.fn() },
    products: { findMany: jest.fn(), updateMany: jest.fn() },
    order_items: { findMany: jest.fn() },
    abandoned_carts: { findUnique: jest.fn(), upsert: jest.fn() },
    notifications: { create: jest.fn(), findFirst: jest.fn() },
    ledger_entries: { create: jest.fn(), findFirst: jest.fn(), findMany: jest.fn() },
    order_cases: { findMany: jest.fn(), findFirst: jest.fn(), count: jest.fn() },
    coupon_redemptions: { findMany: jest.fn(), deleteMany: jest.fn() },
    coupon_user_usage: { updateMany: jest.fn() },
    discount_codes: { updateMany: jest.fn(), findUnique: jest.fn() },
  };
  client.$transaction = (fn: any) => fn(client);
  return { __esModule: true, default: client };
});

jest.mock("@packages/libs/cron-lock", () => ({ acquireCronLock: jest.fn() }));
jest.mock("@packages/libs/job-runs", () => ({
  recordJobRun: jest.fn(),
  recordJobStart: jest.fn(),
  clearJobStart: jest.fn(),
  refreshJobStart: jest.fn(),
  runningHeartbeatOf: jest.requireActual("@packages/libs/job-runs").runningHeartbeatOf,
}));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/utils/unsubscribe-token", () => ({
  unsubscribeUrlFor: jest.fn().mockReturnValue("https://example.test/u"),
}));
jest.mock("@packages/libs/ratings/standing-reviews", () => ({ refreshRatingsForOrder: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  stripe: {
    webhooks: { constructEvent: jest.fn() },
    charges: { retrieve: jest.fn() },
    refunds: { list: jest.fn() },
    paymentIntents: { retrieve: jest.fn(), cancel: jest.fn() },
  },
  logger: { info: jest.fn(), warn: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
  completeOrders: jest.fn(),
  handlePaidOrderCannotComplete: jest.fn(),
  tellBuyerAboutTheRefund: jest.fn(),
  OutOfStockError: class OutOfStockError extends Error {},
  CouponCapReachedError: class CouponCapReachedError extends Error {},
}));
jest.mock("../../apps/order-service/src/utils/stock-reservation", () => ({
  releaseReservation: jest.fn(),
  RESERVATION_MS: 15 * 60 * 1000,
}));
jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
  syncSellerLedgerQuietly: jest.fn(async () => ({ written: [], skipped: "", refusals: [] })),
  syncSellerLedgerInTransaction: jest.fn(async () => ({ written: [], skipped: "", refusals: [] })),
  syncSellerLedgerForOrder: jest.fn(),
  readShopLedger: jest.fn(),
  heldMinorForShop: jest.fn(),
  paidDirectlyToSellerMinor: jest.fn(),
  unattributedMinorForShop: jest.fn(),
  discountMinorForShop: jest.fn(),
  ledgerStartOf: jest.fn(),
  releaseDelayDaysForShop: jest.fn(),
  ORDER_LEDGER_SELECT: {},
}));

const mockProcessRefund = jest.fn();
const mockRefundAlreadyIssued = jest.fn();
const mockRefundState = jest.fn();
jest.mock("../../apps/order-service/src/utils/processRefund", () => ({
  processRefund: (...a: any[]) => mockProcessRefund(...a),
  refundAlreadyIssued: (...a: any[]) => mockRefundAlreadyIssued(...a),
  refundStateAtProvider: (...a: any[]) => mockRefundState(...a),
}));

import prisma from "@packages/libs/prisma";
import { settleManualOrderRefund } from "../../apps/order-service/src/controllers/order";

const db = prisma as any;
const ORDER_ID = "64b7f0f0f0f0f0f0f0f0f0f0";

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.send = jest.fn().mockReturnValue(res);
  return res;
};

/**
 * The filter Prisma would run, over a plain row: enough of the query language for the
 * terms this route uses (equality, `null`, `isSet`, `AND`, `OR`). A term it does not
 * understand throws, so a guard written in a shape the store cannot answer is a failing
 * test rather than a silently matching one.
 */
const matches = (where: any, row: Record<string, any>): boolean => {
  if (!where || typeof where !== "object") return true;
  for (const [key, want] of Object.entries(where)) {
    if (key === "AND") {
      if (!(want as any[]).every((w) => matches(w, row))) return false;
      continue;
    }
    if (key === "OR") {
      if (!(want as any[]).some((w) => matches(w, row))) return false;
      continue;
    }
    const have = row[key];
    if (want && typeof want === "object") {
      const spec = want as any;
      if ("isSet" in spec) {
        const present = have !== null && have !== undefined;
        if (spec.isSet !== present) return false;
        continue;
      }
      throw new Error(`the store cannot evaluate the filter ${key}: ${JSON.stringify(spec)}`);
    }
    if (want === null) {
      if (have !== null && have !== undefined) return false;
      continue;
    }
    if (typeof want === "string") {
      if (String(have) !== want) return false;
      continue;
    }
    if (Number(have) !== Number(want)) return false;
  }
  return true;
};

const rowStore = (row: Record<string, any>) => {
  const state = { row: { ...row }, writes: [] as any[] };
  const apply = (data: Record<string, any>) => {
    for (const [key, value] of Object.entries(data ?? {})) {
      if (value && typeof value === "object" && "increment" in (value as any)) {
        state.row[key] = Math.round(Number(state.row[key] ?? 0)) + Number((value as any).increment);
      } else if (value && typeof value === "object" && "decrement" in (value as any)) {
        state.row[key] = Math.round(Number(state.row[key] ?? 0)) - Number((value as any).decrement);
      } else {
        state.row[key] = value;
      }
    }
  };
  return { state, apply };
};

const settle = async () => {
  const res = makeRes();
  await settleManualOrderRefund(
    { params: { orderId: ORDER_ID }, user: { id: "admin-1" }, body: { reference: "vodafone-1" } } as any,
    res,
    jest.fn(),
  );
  return res;
};

/** A row the queue parked for a person: a cap recorded, money possibly already back. */
const queuedRow = (over: Record<string, any> = {}) => ({
  id: ORDER_ID,
  userId: "buyer-1",
  status: "Paid",
  paymentMethod: "Credit Card",
  // No intent, so the route does not spend a provider round trip in these cases; the
  // pricing case sets one because that round trip is where its window comes from.
  paymentIntentId: null,
  total: 300,
  refundStatus: "manual",
  refundOwedMinor: 30000,
  refundedMinor: 30000,
  refundSettledMinor: null,
  refundSettledBaseMinor: null,
  refundAttempts: 0,
  ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  db.orders.findMany.mockResolvedValue([]);
  db.orders.count.mockResolvedValue(0);
  db.orders.updateMany.mockResolvedValue({ count: 1 });
  db.orders.update.mockResolvedValue({});
  db.order_items.findMany.mockResolvedValue([]);
  db.products.updateMany.mockResolvedValue({ count: 1 });
  db.discount_codes.updateMany.mockResolvedValue({ count: 1 });
  db.coupon_user_usage.updateMany.mockResolvedValue({ count: 1 });
  db.coupon_redemptions.findMany.mockResolvedValue([]);
  db.coupon_redemptions.deleteMany.mockResolvedValue({ count: 0 });
  db.users.findUnique.mockResolvedValue({ id: "buyer-1", name: "Buyer", email: "b@example.test" });
  db.notifications.create.mockResolvedValue({});
  db.ledger_entries.create.mockResolvedValue({});
  db.order_cases.findMany.mockResolvedValue([]);
  db.order_cases.count.mockResolvedValue(0);
  mockProcessRefund.mockResolvedValue({ refunded: false, pending: true, message: "accepted, not paid out" });
  mockRefundAlreadyIssued.mockResolvedValue("not-issued");
  mockRefundState.mockResolvedValue("none");
});

describe("the marker the queue's hand settle writes (row 1303)", () => {
  it("records what the payout sent, in the write that moves the status", async () => {
    const { state, apply } = rowStore(queuedRow());
    db.orders.findUnique.mockResolvedValue({ ...state.row });
    db.orders.updateMany.mockImplementation(async ({ where, data }: any) => {
      if (!matches(where, state.row)) return { count: 0 };
      apply(data);
      state.writes.push({ where, data });
      return { count: 1 };
    });

    const res = await settle();

    expect(res.json.mock.calls[0][0]).toEqual({ settled: true, amountMinor: 30000 });
    // The money moved, and the column that exists to say how much has moved says so.
    expect(state.row.refundSettledMinor).toBe(30000);
    expect(state.row.refundSettledAt).toBeInstanceOf(Date);
    // Nothing was committed as having gone back before this payout, so the committed
    // figure and the marker agree once it lands: one payout, recorded once, in both.
    expect(state.row.refundedMinor).toBe(30000);
    expect(state.row.refundStatus).toBe("refunded");
  });

  it("raises the marker by the payout instead of assigning it to the decision's figure", async () => {
    // A 300 decision whose 200 already went back at the provider: the hand payout sends
    // the 100 that is left, and the marker has to end at the 300 that has moved in total.
    // Assigning the payout would take it down to 100 and lose the provider's 200.
    const { state, apply } = rowStore(queuedRow({ refundSettledMinor: 20000 }));
    db.orders.findUnique.mockResolvedValue({ ...state.row });
    db.orders.updateMany.mockImplementation(async ({ where, data }: any) => {
      if (!matches(where, state.row)) return { count: 0 };
      apply(data);
      state.writes.push({ where, data });
      return { count: 1 };
    });

    const res = await settle();

    expect(res.json.mock.calls[0][0]).toEqual({ settled: true, amountMinor: 10000 });
    expect(state.row.refundSettledMinor).toBe(30000);
    expect(db.ledger_entries.create.mock.calls[0][0].data.amountMinor).toBe(10000);
  });

  it("leaves the stamp alone when nothing was owed, because nothing moved", async () => {
    // Every penny is already back and the row is still in the queue. There is no payout
    // to record, so there is no new moment to stamp: the marker keeps the time the money
    // actually came back.
    const whenTheMoneyCameBack = new Date("2026-11-02T10:00:00.000Z");
    const { state, apply } = rowStore(
      queuedRow({
        refundOwedMinor: null,
        refundSettledMinor: 30000,
        refundSettledAt: whenTheMoneyCameBack,
      }),
    );
    db.orders.findUnique.mockResolvedValue({ ...state.row });
    db.orders.updateMany.mockImplementation(async ({ where, data }: any) => {
      if (!matches(where, state.row)) return { count: 0 };
      apply(data);
      state.writes.push({ where, data });
      return { count: 1 };
    });

    const res = await settle();

    expect(res.json.mock.calls[0][0]).toEqual({ settled: true, amountMinor: 0 });
    expect(db.ledger_entries.create).not.toHaveBeenCalled();
    expect(state.row.refundSettledMinor).toBe(30000);
    expect(state.row.refundSettledAt).toBe(whenTheMoneyCameBack);
  });
});

describe("the price the queue's hand settle pays (row 1444)", () => {
  it("refuses the payout when a settlement moved the row after it was read", async () => {
    // The row as this request read it: a 300 cap with 100 already back, so 200 is owed.
    // Between that read and the write - the provider probe in between is a round trip to
    // Stripe - another 100 settles at the provider. The status stays "manual", so a guard
    // on the status alone lets this through at 200 over the 100 that is actually left.
    const { state, apply } = rowStore(
      queuedRow({ refundSettledMinor: 10000, paymentIntentId: "pi_1" }),
    );
    db.orders.findUnique.mockResolvedValue({ ...state.row });
    db.orders.updateMany.mockImplementation(async ({ where, data }: any) => {
      if (data?.refundStatus === "refunded") {
        // The partial lands first: the marker rises, the status does not move.
        state.row.refundSettledMinor = 20000;
      }
      if (!matches(where, state.row)) return { count: 0 };
      apply(data);
      state.writes.push({ where, data });
      return { count: 1 };
    });

    const res = await settle();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json.mock.calls[0][0].message).toMatch(/refund changed while you were looking at it/);
    // Nothing was paid, and the row is still the queue's to settle at the new price.
    expect(db.ledger_entries.create).not.toHaveBeenCalled();
    expect(state.row.refundStatus).toBe("manual");
    expect(state.row.refundSettledMinor).toBe(20000);
  });

  it("pays when the row is still the one it priced, marker and all", async () => {
    // The same row with nothing landing in between: the pin has to let its own figures
    // through, or the guard would refuse every settle on a row that never moved.
    const { state, apply } = rowStore(
      queuedRow({ refundSettledMinor: 10000, paymentIntentId: "pi_1" }),
    );
    db.orders.findUnique.mockResolvedValue({ ...state.row });
    db.orders.updateMany.mockImplementation(async ({ where, data }: any) => {
      if (!matches(where, state.row)) return { count: 0 };
      apply(data);
      state.writes.push({ where, data });
      return { count: 1 };
    });

    const res = await settle();

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json.mock.calls[0][0]).toEqual({ settled: true, amountMinor: 20000 });
    expect(state.row.refundSettledMinor).toBe(30000);
  });
});

describe("the base a queue-settled row carries", () => {
  it("carries none, because the cap it would be a base of is cleared in the same write", async () => {
    // A base says which marker a cap was written beside, so a reader can tell money that
    // settled since the cap from money that settled before it. This write clears the cap,
    // which leaves no committed decision for a base to describe. Carrying the old one
    // forward would claim a cap at a figure no cap ever saw; a later cap sets its own base
    // from the marker it reads.
    const { state, apply } = rowStore(
      queuedRow({ refundSettledMinor: 10000, refundSettledBaseMinor: 0 }),
    );
    db.orders.findUnique.mockResolvedValue({ ...state.row });
    db.orders.updateMany.mockImplementation(async ({ where, data }: any) => {
      if (!matches(where, state.row)) return { count: 0 };
      apply(data);
      state.writes.push({ where, data });
      return { count: 1 };
    });

    const res = await settle();

    expect(res.json.mock.calls[0][0]).toEqual({ settled: true, amountMinor: 20000 });
    expect(state.row.refundSettledBaseMinor).toBeNull();
    expect(state.row.refundOwedMinor).toBeNull();
    expect(state.row.refundSettledMinor).toBe(30000);
  });
});

// The two hand routes, on one order. This one is the queue's; the other is
// settleManualRefund (case-decision.ts:434), which closes a case by recording the cash a
// person handed over. Each was read on its own and each is right on its own; nothing had
// looked at the pair, so the pairing is what this case drives: the row the case route
// leaves behind, handed to the queue route.
//
// settleManualRefund's close is one update that writes refundStatus "refunded", the marker
// and the cleared cap and base together (case-decision.ts:847-880). The row below is that
// write's result, and the assertion is that the second route will not price it: a refusal
// here is the gate doing the work, not a price that happens to come out at zero, which is
// why the marker is set to the whole order and the cap is cleared.
describe("the row a case's hand payout already closed", () => {
  it("refuses it, so the two hand routes cannot pay one order twice", async () => {
    const { state, apply } = rowStore(
      queuedRow({
        refundStatus: "refunded",
        refundOwedMinor: null,
        refundSettledMinor: 30000,
        refundSettledBaseMinor: null,
      }),
    );
    db.orders.findUnique.mockResolvedValue({ ...state.row });
    db.orders.updateMany.mockImplementation(async ({ where, data }: any) => {
      if (!matches(where, state.row)) return { count: 0 };
      apply(data);
      state.writes.push({ where, data });
      return { count: 1 };
    });

    const res = await settle();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json.mock.calls[0][0]).toEqual({
      status: "error",
      message: "This order has no refund waiting for a person, so there is nothing to settle.",
    });
    // Nothing was written, nothing was debited, and the provider was not even asked:
    // the refusal is the status gate, which is the first thing this route reads.
    expect(state.writes).toEqual([]);
    expect(db.ledger_entries.create).not.toHaveBeenCalled();
    expect(mockRefundState).not.toHaveBeenCalled();
    expect(mockProcessRefund).not.toHaveBeenCalled();
  });
});
