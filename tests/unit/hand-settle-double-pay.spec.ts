// The admin hand settle must not pay a refund that already went back.
//
// Measured before the fix, driving the real writers: a 300.00 order carrying 200.00
// already settled was cancelled, the cancel path wrote refundOwedMinor 0 from the
// committed figure, the day-old sweep turned that 0 into the WHOLE order, and
// settleManualOrderRefund wrote a 30000 debit on a row where 20000 had already gone
// back - 500.00 paid on a 300.00 order.
//
// The two figures are answers to different halves of one question and neither is
// enough alone:
//   refundOwedMinor    the cap recorded when the row was queued. Nothing lowers it
//                      when money moves afterwards, so it goes stale high.
//   refundSettledMinor the money that actually went back. Zero on a row whose refund
//                      never left, so alone it prices a real debt at nothing.
// `refundStillOwedMinor` is the one definition both the queue and the payout use.
import {
  HAND_PAYOUT_REFERENCE_MAX,
  HAND_PAYOUT_REFERENCE_REQUIRED,
} from "@packages/utils/hand-payout-reference";
import { asTransactionHandle } from "../helpers/interactive-transaction-fixture";

jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("node-cron", () => ({
  __esModule: true,
  default: { schedule: jest.fn(() => ({ stop: jest.fn(), start: jest.fn() })) },
}));

const mockRedis = { get: jest.fn(), set: jest.fn(), del: jest.fn(), ttl: jest.fn() };
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: mockRedis }));

// The raw commands this client was asked to run. The version write is one `findAndModify` with a
// `$ifNull` pipeline, which is the only way a row with no `stateVersion` comes out holding one. A
// client that does not answer it makes the writer throw inside the transaction and the cancel path's
// catch turn that into the refusal these cases assert - green on the missing method rather than on
// the code under test. The pin at the end of this file is what keeps that visible.
const mockRawCommands: any[] = [];
/** Undo the current case's writes, for the transaction wrapper above. */
let rollback: (() => void) | null = null;
/** How many times any undo has run. Only the leak case below reads it: an undo left standing by the
 *  previous case is invisible in the row it restores, which is out of scope, and visible here. */
let undoRuns = 0;
jest.mock("@packages/libs/prisma", () => {
  const client: any = {
    // Declared, not defaulted: the drift reads and writes are on the payment, and a double without
    // the member is a TypeError rather than a silent empty answer.
    payment_drifts: { findUnique: jest.fn(async () => null), findMany: jest.fn(async () => []), upsert: jest.fn(async () => ({})), updateMany: jest.fn(async () => ({ count: 1 })) },
    order_events: {
    // The cancel route now reads the order's log (order-cancel-refund-on-record.ts). These fixtures
    // carry no events, so an empty log is the answer a real empty log gives.
    findMany: jest.fn().mockResolvedValue([]), findUnique: jest.fn().mockResolvedValue(null), create: jest.fn(async (args: any) => args?.data ?? {}) },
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
    order_cases: { aggregateRaw: jest.fn(async () => []), findMany: jest.fn(), findFirst: jest.fn(), count: jest.fn() },
    coupon_redemptions: { findMany: jest.fn(), deleteMany: jest.fn() },
    coupon_user_usage: { updateMany: jest.fn() },
    discount_codes: { updateMany: jest.fn(), findUnique: jest.fn() },
    $runCommandRaw: jest.fn(async (command: any) => {
      mockRawCommands.push(command);
      // A row carrying the version the write lands on, not an empty object: the empty one is a row
      // with no version, which is the state the write exists to remove, and nothing here reads it -
      // so a double that answered {} would let a broken chain pass.
      if (command?.findAndModify === "orders") return { value: { stateVersion: 1 } };
      throw new Error(`the double does not model the raw command ${JSON.stringify(command)}`);
    }),
  };
  // The transaction gets its own drift double rather than the same one, because the two reads this
  // route makes are distinguished by which client they go through and by nothing else: the guard
  // outside the transaction asks `prisma`, the re-read inside asks `tx`. Handing both the same fake
  // made a case that answers by call order, which is a double reading its call site rather than its
  // argument - and it is why the outer-arm case could not tell the two arms apart.
  const txClient: any = { ...client, payment_drifts: { findUnique: jest.fn(async () => null) } };
  // The transaction rolls back, because the production one does. Without that a write that throws
  // inside it leaves every row change it followed in place, so a case whose subject is the money
  // cannot tell a refused write from a completed one - which is how this suite stayed green on a
  // double that could not answer the version write at all. A case that wants the rollback sets
  // `rollback` to an undo of its own store before it drives the code.
  //
  // Two limits, so nobody reads more into it than it does. It undoes only what the case's own undo
  // touches - here the row and the write log - and not the ledger, notification or order_items
  // mocks, which keep whatever they recorded: a case that asserts on those has to undo them itself
  // or assert before the throw. And nothing reads between the write and the undo, because the undo
  // runs in the catch before the error leaves, so a case cannot observe the half-written state from
  // outside - that is what makes it a rollback rather than a repair.
  client.$transaction = async (fn: any) => {
    try {
      return await fn(require("../helpers/interactive-transaction-fixture").asTransactionHandle(txClient));
    } catch (error) {
      rollback?.();
      throw error;
    }
  };
  client.__tx = txClient;
  return { __esModule: true, default: client };
});

jest.mock("@packages/libs/cron-lock", () => ({ acquireCronLock: jest.fn() }));
jest.mock("@packages/libs/job-runs", () => ({
  recordJobRun: jest.fn(),
  // scheduleJob marks a run as in flight for the cron dashboard (row 1387), so a
  // mock of this module has to carry those two or every registered job throws.
  recordJobStart: jest.fn(),
  clearJobStart: jest.fn(),
  // The mark is a heartbeat, not a fixed lifetime: scheduleJob asks how
  // often to refresh it and refreshes it while the run is alive, so the
  // mock carries both rather than leaving a registered job to throw.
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
const mockSyncInTransaction = jest.fn(async () => ({ written: [], skipped: "", refusals: [] }));
jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
  syncSellerLedgerQuietly: jest.fn(async () => ({ written: [], skipped: "", refusals: [] })),
  syncSellerLedgerInTransaction: (...a: any[]) => mockSyncInTransaction(...(a as [])),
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
  // The settle route reads the ids with the state now, so the double answers the richer shape
  // from the same fn: a case that says "the provider sent it" still says it once.
  refundAtProvider: async (...a: any[]) => ({ state: await mockRefundState(...a), refundIds: [] }),
}));

import { deriveOrderState } from "@packages/utils/order-state";
import prisma from "@packages/libs/prisma";
import { caseHandRefundPrice, refundStillOwedMinor } from "@packages/utils/order-status";
import { refundRecord } from "../../apps/order-service/src/utils/order-refund-record";
import { handPayoutRecordedCopy } from "../../apps/order-service/src/utils/buyer-refund-copy";
import { cancelOrder, settleManualOrderRefund } from "../../apps/order-service/src/controllers/order";
import { ORDER_REFUND_UNATTRIBUTED_MESSAGE_WITHOUT_CASE } from "../../apps/order-service/src/utils/case-decision";
import { PENDING_REFUND_SELECT, settlePendingRefund } from "../../apps/order-service/src/utils/settle-pending-refund";

// The sweep's hand-off now writes the row and appends its `refund_committed` event in one
// transaction, so a double for `deps.prisma` has to be able to open one. The handle the callback
// receives is marked the way Prisma marks an interactive transaction, and it reads through to the
// same fixture, so every assertion below still sees the calls it made.
const withTx = (client: any) => ({
  ...client,
  $transaction: (fn: any) =>
    fn(require("../helpers/interactive-transaction-fixture").asTransactionHandle({ ...client })),
});


const db = prisma as any;
const ORDER_ID = "64b7f0f0f0f0f0f0f0f0f0f0";

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.send = jest.fn().mockReturnValue(res);
  return res;
};

const paidOrder = (over: Record<string, any> = {}) => ({
  id: ORDER_ID,
  userId: "buyer-1",
  isDeleted: false,
  status: "Paid",
  paymentMethod: "Credit Card",
  paymentIntentId: "pi_1",
  deliveryStatus: null,
  total: 300,
  refundedMinor: 30000,
  refundSettledMinor: 20000,
  refundStatus: null,
  shopId: "shop-1",
  items: [{ productId: "p1", quantity: 1, price: 300 }],
  ...over,
});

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

beforeEach(() => {
  jest.clearAllMocks();
  // Cleared per case. `rollback` is a module-level binding set by whichever case wants it, so left
  // standing the first case after this one that throws inside a transaction would call the previous
  // case's undo: it would restore a store that is out of scope and leave its own row half-written,
  // which is the defect this wrapper exists to remove, reproduced one case later.
  rollback = null;
  undoRuns = 0;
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

describe("the amount a person still has to send", () => {
  it("is the order less the money that went back, not the whole order", () => {
    // Both rows carry refundedMinor on purpose: on a cancelled row that column holds
    // the whole order as a reservation, and that is the shape production produces.
    // The case is that a row saying the whole order is committed still prices at what
    // is left, so the fixture keeps the reservation instead of a shape no writer makes.
    // The row is hoisted out of the call because a fresh literal in a typed position is
    // checked for excess properties and these rows are not the function's parameter
    // type: the property is the point of the fixture, not an argument to the formula.
    // 200 of a 300 order already settled, 100 committed and not moved. The status is on
    // both rows because a cancellation writes "pending" beside the reservation
    // (order-cancel.ts:220-232), and a row without one is an order no refund path has
    // touched: that row owes nothing, whatever its refundedMinor says.
    const reserved = { total: 300, refundStatus: "pending", refundedMinor: 30000, refundSettledMinor: 20000 };
    expect(refundStillOwedMinor(reserved)).toBe(10000);
    // Nothing settled yet: the whole order, which is why the queue records a cap.
    const nothingSettledYet = { total: 300, refundStatus: "pending", refundedMinor: 30000, refundSettledMinor: null };
    expect(refundStillOwedMinor(nothingSettledYet)).toBe(30000);
    // Everything settled: nothing left to send.
    expect(refundStillOwedMinor({ total: 300, refundSettledMinor: 30000, refundOwedMinor: 30000 })).toBe(0);
    // A cap smaller than the order is a decision's own amount, and it wins.
    expect(refundStillOwedMinor({ total: 300, refundOwedMinor: 10000, refundSettledMinor: 0 })).toBe(10000);
    // Done or with the bank: no debt to put in front of a seller.
    expect(refundStillOwedMinor({ total: 300, refundOwedMinor: 30000, refundStatus: "refunded" })).toBe(0);
    expect(refundStillOwedMinor({ total: 300, refundOwedMinor: 30000, refundStatus: "disputed" })).toBe(0);
  });

  it("keeps a cap that was recorded after money had already moved", () => {
    // The rejected arithmetic was max(0, cap - settled): a cap of 200 recorded when
    // 100 had already gone back would read 100, and the buyer would be sent 100 for
    // a debt of 200. The cap already netted that money out when it was written, so
    // the settled figure can only ever bound it from the other side.
    expect(refundStillOwedMinor({ total: 300, refundOwedMinor: 20000, refundSettledMinor: 10000 })).toBe(20000);
    expect(Math.max(0, 20000 - 10000)).toBe(10000);
  });

  it("prices a row with no total from its cap rather than inventing zero", () => {
    expect(refundStillOwedMinor({ refundOwedMinor: 40000, refundSettledMinor: 0 })).toBe(40000);
  });
});

describe("the cancel path, the day-old sweep and the hand settle", () => {
  it("no longer turns a settled row into a second full payout", async () => {
    mockRawCommands.length = 0;
    // 1. A paid 300 order whose whole amount is committed: 200 settled, 100 not moved.
    const { state, apply } = rowStore(paidOrder());
    // This case's store is the one the transaction rolls back, so a write that throws part-way
    // leaves the row as it was rather than half-moved.
    const before = { row: { ...state.row }, writes: [...state.writes] };
    rollback = () => {
      state.row = { ...before.row };
      state.writes.length = 0;
      state.writes.push(...before.writes);
    };
    db.orders.findUnique.mockResolvedValue({ ...state.row });
    db.orders.updateMany.mockImplementation(async ({ data }: any) => {
      apply(data);
      state.writes.push(data);
      return { count: 1 };
    });
    db.orders.update.mockImplementation(async ({ data }: any) => {
      apply(data);
      state.writes.push(data);
      return {};
    });

    // 2. The buyer cancels; the provider accepts the refund without paying it out.
    await cancelOrder({ params: { orderId: ORDER_ID }, user: { id: "buyer-1" } } as any, makeRes(), jest.fn());
    const queued = state.writes.filter((w) => w && w.refundStatus === "pending").pop();
    // The cap the cancel path records is the order less what was committed at that
    // moment, which is 0 here - the whole order was already promised. It is a cap,
    // not a balance: the settled figure is what says how much of it is still to send.
    expect(queued.refundOwedMinor).toBe(0);
    expect(state.row.refundStatus).toBe("pending");

    // 3. A day passes and the sweep parks the row for a person.
    const sweepState = { row: { ...state.row } };
    const sweepApply = (data: Record<string, any>) => {
      for (const [key, value] of Object.entries(data ?? {})) sweepState.row[key] = value;
    };
    const deps = {
      prisma: withTx({
        order_events: { findUnique: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]), create: jest.fn(async (args: any) => args?.data ?? {}) },
        $runCommandRaw: jest.fn(async () => ({ value: { stateVersion: 2 } })),
        orders: {
          updateMany: jest.fn(async ({ data }: any) => {
            sweepApply(data);
            return { count: 1 };
          }),
          findUnique: jest.fn(async () => ({ stateVersion: 1, stateProjection: null, lastEventAt: null, refundSettledMinor: 0, total: 100 })),
        },
        notifications: { create: jest.fn(async () => ({})) },
        users: {
          findFirst: jest.fn(async () => ({ id: "admin-1" })),
          findUnique: jest.fn(async () => ({ id: "admin-1" })),
        },
      }),
      refundAlreadyIssued: mockRefundAlreadyIssued,
      refundStateAtProvider: async (...a: any[]) => ({ state: await mockRefundState(...a), refundIds: [] }),
      processRefund: mockProcessRefund,
      logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn() },
    };
    const order = {
      ...sweepState.row,
      updatedAt: new Date(Date.now() - 48 * 60 * 60 * 1000),
      refundAttempts: 1,
      refundLastAttemptAt: new Date(Date.now() - 40 * 60 * 60 * 1000),
    };
    const outcome = await settlePendingRefund(order as any, deps as any);
    expect(outcome.state).toBe("manual");
    // The whole order used to land here (30000) and the hand settle paid it over
    // the 20000 that had already gone back. What is still owed is the 100.
    expect(sweepState.row.refundOwedMinor).toBe(10000);

    // 4. The admin settles it: the debit is the money not yet back, not the order.
    db.orders.findUnique.mockResolvedValue({ ...sweepState.row, refundStatus: "manual" });
    mockRefundState.mockResolvedValue("none");
    const res = await settle();
    expect(res.json.mock.calls[0][0]).toEqual({ settled: true, amountMinor: 10000 });
    const ledger = db.ledger_entries.create.mock.calls.map((c: any[]) => c[0].data);
    expect(ledger).toHaveLength(1);
    expect(ledger[0].amountMinor).toBe(10000);

    // And the version moved, which is a side effect the guard cannot produce: it returns before
    // issuing any command, so a client that cannot answer the write leaves this empty while every
    // assertion above still reads the same. Without this line the case is green on a refusal it
    // cannot tell apart from the write it claims to test.
    expect(mockRawCommands.filter((command) => command?.findAndModify === "orders").length).toBeGreaterThan(0);
    // And the refusal this case asserts is not the guard's: the guard's sentence names the missing
    // method, so if that sentence was logged the refusal above is the double failing rather than the
    // payout being refused.
    expect(JSON.stringify((deps as any).logger.error.mock.calls)).not.toContain("$runCommandRaw");
  });

  it("takes a settlement that landed after a legacy row was queued off the cap", async () => {
    // A legacy shape, not the writer's output (row 1337). The queue records a cap net of what has
    // already gone back, so a row written today carries the 200 it still owed, not the whole 300.
    // This row is the older one: the cap was written at the whole order, and then a 100 partial
    // settled at the provider and the marker rose - and nothing touched the cap, which is the fact
    // the old arithmetic missed. Kept as a case because those rows exist in the table and this is
    // the only fixture that prices one.
    const queuedRow = {
      id: ORDER_ID,
      refundStatus: "manual",
      refundOwedMinor: 30000,
      total: 300,
      refundedMinor: 30000,
      refundSettledMinor: 10000,
      refundAttempts: 1,
      userId: "buyer-1",
      paymentMethod: "Credit Card",
      paymentIntentId: "pi_1",
    };
    db.orders.findUnique.mockResolvedValue(queuedRow);
    mockRefundState.mockResolvedValue("none");

    const res = await settle();

    expect(res.json.mock.calls[0][0]).toEqual({ settled: true, amountMinor: 20000 });
    const ledger = db.ledger_entries.create.mock.calls.map((c: any[]) => c[0].data);
    expect(ledger[0].amountMinor).toBe(20000);
  });

  it("records the row as settled with no payout when the money is already back", async () => {
    db.orders.findUnique.mockResolvedValue({
      id: ORDER_ID,
      refundStatus: "manual",
      refundOwedMinor: 30000,
      total: 300,
      refundedMinor: 30000,
      refundSettledMinor: 30000,
      refundAttempts: 1,
      userId: "buyer-1",
      paymentMethod: "Credit Card",
      paymentIntentId: "pi_1",
    });
    mockRefundState.mockResolvedValue("none");

    const res = await settle();

    // Closing the row is right - the refund is finished - and no debit is written,
    // because there is nothing left to send.
    expect(res.json.mock.calls[0][0]).toEqual({ settled: true, amountMinor: 0 });
    expect(db.ledger_entries.create).not.toHaveBeenCalled();
    // And nothing is said to the buyer: the refunded notice carries the amount,
    // so sending it here reads "Order ... was refunded 0.00" over a refund that
    // had already gone back.
    expect(db.notifications.create).not.toHaveBeenCalled();
  });

  it("debits the recorded commitment less what moved, not the order total", async () => {
    db.orders.findUnique.mockResolvedValue({
      id: ORDER_ID,
      refundStatus: "manual",
      refundOwedMinor: null,
      total: 500,
      refundedMinor: 30000,
      refundSettledMinor: 10000,
      userId: "buyer-1",
      paymentMethod: "Credit Card",
      paymentIntentId: "pi_1",
    });
    mockRefundState.mockResolvedValue("none");

    const res = await settle();

    expect(res.json.mock.calls[0][0]).toEqual({ settled: true, amountMinor: 20000 });
    expect(db.ledger_entries.create).toHaveBeenCalledTimes(1);
    expect(db.ledger_entries.create.mock.calls[0][0].data.amountMinor).toBe(20000);
    expect(db.orders.updateMany.mock.calls[0][0].where.AND).toContainEqual({ refundedMinor: 30000 });
  });

  it("bounds the commitment at the order's total, so an over-committed row cannot price a payout above it", async () => {
    // 350.00 committed against a 300.00 order with 250.00 settled: the 100.00 difference is a
    // settlement lag, not a debt, and a buyer can never be owed more than they paid on the order.
    // The unbounded arm offered 100.00 here - and the sweep would have asked the provider for it.
    db.orders.findUnique.mockResolvedValue({
      id: ORDER_ID,
      refundStatus: "manual",
      refundOwedMinor: 0,
      total: 300,
      refundedMinor: 35_000,
      refundSettledMinor: 25_000,
      userId: "buyer-1",
      paymentMethod: "Credit Card",
      paymentIntentId: "pi_1",
    });
    mockRefundState.mockResolvedValue("none");

    const res = await settle();

    // The total, bounded, less the money that moved: the same 50.00 `refundStillOwedMinor` answers
    // for this row, and 50.00 below what the unbounded arm offered.
    expect(res.json.mock.calls[0][0]).toEqual({ settled: true, amountMinor: 5000 });
    expect(db.ledger_entries.create.mock.calls[0][0].data.amountMinor).toBe(5000);
  });

  it("prices a row committed at exactly its total as it always did", async () => {
    // The control: the bound changes nothing at or below the total. 300.00 committed on a 300.00
    // order with 100.00 settled still prices the 200.00 that has not moved.
    db.orders.findUnique.mockResolvedValue({
      id: ORDER_ID,
      refundStatus: "manual",
      refundOwedMinor: 0,
      total: 300,
      refundedMinor: 30_000,
      refundSettledMinor: 10_000,
      userId: "buyer-1",
      paymentMethod: "Credit Card",
      paymentIntentId: "pi_1",
    });
    mockRefundState.mockResolvedValue("none");

    const res = await settle();

    expect(res.json.mock.calls[0][0]).toEqual({ settled: true, amountMinor: 20000 });
  });

  it("fills a missing committed figure with what has gone back, not with the payout", async () => {
    // A row queued with no refundedMinor: left absent it reads as never refunded,
    // and a row reading "refunded" with nothing committed is priced by
    // netRevenueOf at the whole order. The payout here is 0, so filling from the
    // payout alone would write exactly that.
    db.orders.findUnique.mockResolvedValue({
      id: ORDER_ID,
      refundStatus: "manual",
      refundOwedMinor: 30000,
      total: 300,
      refundedMinor: null,
      refundSettledMinor: 30000,
      refundAttempts: 1,
      userId: "buyer-1",
      paymentMethod: "Credit Card",
      paymentIntentId: "pi_1",
    });
    mockRefundState.mockResolvedValue("none");

    const res = await settle();

    expect(res.json.mock.calls[0][0]).toEqual({ settled: true, amountMinor: 0 });
    const filled = db.orders.updateMany.mock.calls
      .map((c: any[]) => c[0].data)
      .filter((d: any) => d && "refundedMinor" in d);
    expect(filled).toHaveLength(1);
    expect(filled[0].refundedMinor).toBe(30000);
  });

  it("still pays the whole order when nothing has gone back", async () => {
    // The row the queue exists for: cancelled, the provider refused the refund,
    // nothing has moved. The fix must not turn this into a zero payout.
    db.orders.findUnique.mockResolvedValue({
      id: ORDER_ID,
      refundStatus: "manual",
      refundOwedMinor: 30000,
      total: 300,
      refundedMinor: 30000,
      refundSettledMinor: null,
      refundAttempts: 1,
      userId: "buyer-1",
      paymentMethod: "Credit Card",
      paymentIntentId: "pi_1",
    });
    mockRefundState.mockResolvedValue("none");

    const res = await settle();

    expect(res.json.mock.calls[0][0]).toEqual({ settled: true, amountMinor: 30000 });
    expect(db.ledger_entries.create.mock.calls[0][0].data.amountMinor).toBe(30000);
    // The buyer hears about the money that was handed over, for the amount it
    // recorded.
    expect(db.notifications.create).toHaveBeenCalledTimes(1);
    const message = String(db.notifications.create.mock.calls[0][0].data.message);
    expect(message).toMatch(/300\.00/);
    // And in the same words the case route uses for the same event, built by the same function.
    // Two builders for one payout is how the bell and the refunds surface came to describe one
    // handover in two vocabularies; the scope is the only thing this route decides.
    expect(db.notifications.create.mock.calls[0][0].data).toMatchObject(
      handPayoutRecordedCopy({ amountMinor: 30000, scope: "order" })
    );
    // The lead names what was paid, not that the order was refunded: this route settles an
    // amount, and a part payout over an "Order X was refunded" lead is the completeness claim
    // #2171 removed from the order card.
    expect(message).not.toMatch(/Order .* was refunded/);
    // And the sentence beside the lead makes no completeness claim either: this route settles an
    // amount, so "the payment was refunded" over a part payout repeats the claim the lead just
    // stopped making, on the surface the cut exists to make accurate.
    expect(message).not.toMatch(/The payment was refunded/);
    // And it still names the figure the payout recorded, in the words the cash arm already used:
    // the buyer reads the amount and who paid it, without a clause claiming the whole payment
    // came back.
    expect(message).toContain(
      "300.00 EGP was paid back to you by our team rather than through your payment method"
    );
  });
});

describe("the sweep's projection", () => {
  it("prices the row out of the fields the job actually selects", async () => {
    // A driven case cannot catch a missing select: every test hands over a whole
    // object, so a field the projection drops still arrives and the suite stays
    // green while production reads undefined - which the formula treats as zero.
    // This builds the order out of PENDING_REFUND_SELECT's own keys, so the only
    // fields the sweep can see are the ones the job and the CLI really fetch.
    const values: Record<string, any> = {
      id: ORDER_ID,
      userId: "buyer-1",
      paymentMethod: "Credit Card",
      paymentIntentId: "pi_1",
      total: 300,
      updatedAt: new Date(Date.now() - 48 * 60 * 60 * 1000),
      refundAttempts: 1,
      refundLastAttemptAt: new Date(Date.now() - 40 * 60 * 60 * 1000),
      refundedMinor: 30000,
      refundNote: null,
      refundOwedMinor: 0,
      refundSettledMinor: 20000,
      // The sweep is a queue of rows a refund was requested on, so the status is there.
      // Left out, the row would look like an order no refund path has touched.
      refundStatus: "pending",
    };
    const selected: Record<string, any> = {};
    for (const key of Object.keys(PENDING_REFUND_SELECT)) selected[key] = values[key];

    // The money that went back has to survive the projection: drop it and the row
    // below is priced at the whole order again.
    expect(Object.keys(PENDING_REFUND_SELECT)).toContain("refundSettledMinor");
    // The status is what tells a queued row from a healthy one, and the formula reads it
    // before it prices anything.
    expect(Object.keys(PENDING_REFUND_SELECT)).toContain("refundStatus");
    expect(selected.refundSettledMinor).toBe(20000);

    const written: Record<string, any> = {};
    const deps = {
      prisma: withTx({
        order_events: { findUnique: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]), create: jest.fn(async (args: any) => args?.data ?? {}) },
        $runCommandRaw: jest.fn(async () => ({ value: { stateVersion: 2 } })),
        orders: {
          updateMany: jest.fn(async ({ data }: any) => {
            Object.assign(written, data);
            return { count: 1 };
          }),
          findUnique: jest.fn(async () => ({ stateVersion: 1, stateProjection: null, lastEventAt: null, refundSettledMinor: 0, total: 100 })),
        },
        notifications: { create: jest.fn(async () => ({})) },
        users: {
          findFirst: jest.fn(async () => ({ id: "admin-1" })),
          findUnique: jest.fn(async () => ({ id: "admin-1" })),
        },
      }),
      refundAlreadyIssued: mockRefundAlreadyIssued,
      refundStateAtProvider: async (...a: any[]) => ({ state: await mockRefundState(...a), refundIds: [] }),
      processRefund: mockProcessRefund,
      logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn() },
    };

    const outcome = await settlePendingRefund(selected as any, deps as any);

    expect(outcome.state).toBe("manual");
    expect(written.refundOwedMinor).toBe(10000);
  });
});

describe("the hand route prices from the base its cap was written beside", () => {
  it("pays the cap less what settled since it, not the whole order", async () => {
    // Row 1300, on the route a person clicks: a row the cancel path now writes - cap
    // 800.00, base 0 - with 200.00 settled after it. Every read below is projected
    // through the select the route itself asks for, so a select that lost the base
    // falls to the absent-base arm and prices the order's whole history against this
    // one cap: 800.00 here, while the sweep pays 600.00 for the same row.
    const row: Record<string, any> = {
      id: ORDER_ID,
      refundStatus: "manual",
      refundOwedMinor: 80000,
      refundSettledBaseMinor: 0,
      total: 1000,
      refundedMinor: 80000,
      refundSettledMinor: 20000,
      refundAttempts: 1,
      userId: "buyer-1",
      paymentMethod: "Credit Card",
      paymentIntentId: "pi_1",
      needsReconciliationAt: null,
      reconciliationReason: null,
      reconciliationKind: null,
      chargebackLostAt: null,
    };
    const selects: any[] = [];
    db.orders.findUnique.mockImplementation(async ({ select }: any) => {
      selects.push(select);
      if (!select) return { ...row };
      const projected: Record<string, any> = {};
      for (const key of Object.keys(select)) if (key in row) projected[key] = row[key];
      return projected;
    });
    mockRefundState.mockResolvedValue("none");

    const res = await settle();

    // By name, because a guard against a column the projection does not select reads
    // undefined and passes.
    expect(Object.keys(selects[0])).toContain("refundSettledBaseMinor");
    expect(Object.keys(selects[0])).toContain("refundSettledMinor");
    expect(res.json.mock.calls[0][0]).toEqual({ settled: true, amountMinor: 60000 });
    const ledger = db.ledger_entries.create.mock.calls.map((c: any[]) => c[0].data);
    expect(ledger).toHaveLength(1);
    expect(ledger[0].amountMinor).toBe(60000);
  });
});

describe("the marker the sweep writes when it settles a refund", () => {
  // The sweep was the one writer that closed an order on a provider refund without
  // recording that the money moved: it wrote "refunded" and the committed total, left
  // the marker alone, and the price a case asks then read the whole decision as still
  // owed. Measured on this row against origin/master: owed 30000, a 300.00 payout over
  // the provider's 300.00. With the status guard it is "unprovable" - a person is asked
  // instead of paid, which is the right answer to a row that cannot prove its figure but
  // still stops the refund from closing on its own. What the marker buys is the answer
  // itself: the row knows what moved, so the decision prices at zero and nobody is asked.

  const cancelledRow = (over: Record<string, any> = {}) => ({
    id: ORDER_ID,
    userId: "buyer-1",
    isDeleted: false,
    status: "Cancelled",
    paymentMethod: "Credit Card",
    paymentIntentId: "pi_1",
    total: 300,
    refundedMinor: 30000,
    refundSettledMinor: null,
    refundOwedMinor: 0,
    refundStatus: "pending",
    refundAttempts: 1,
    refundLastAttemptAt: new Date(Date.now() - 40 * 60 * 60 * 1000),
    updatedAt: new Date(Date.now() - 48 * 60 * 60 * 1000),
    ...over,
  });

  const sweepDeps = (written: any[], events: any[] = [], markerBefore: number | null = null) => {
    // The row the writes leave behind, so the read the event append makes answers what this
    // transaction wrote rather than a canned figure: the marker it lands on is what decides `full`.
    //
    // It starts at the marker the row under test carries, because the sweep prices its remainder
    // from THIS read (settle-pending-refund.ts, `settledMarker`): a double that answers 0 for a row
    // handed in with no marker describes a row that is not the one being driven, and the write then
    // takes the increment arm on a row the case says has none.
    const row: any = {
      refundSettledMinor: markerBefore,
      total: 300,
      stateVersion: 1,
      stateProjection: null,
      lastEventAt: null,
    };
    const orders = {
      updateMany: jest.fn(async ({ data }: any) => {
        written.push(data);
        for (const [key, value] of Object.entries(data ?? {})) {
          if (value && typeof value === "object" && "increment" in (value as any)) {
            row[key] = Number(row[key] ?? 0) + Number((value as any).increment);
          } else {
            row[key] = value;
          }
        }
        return { count: 1 };
      }),
      findUnique: jest.fn(async () => ({ ...row })),
    };
    // Stateful, because the writer refuses a second event for a key it already holds: a double that
    // always answers "not there" cannot fail when the key stops being unique.
    const order_events = {
      findUnique: jest.fn(async (args: any) =>
        events.find((row) => row?.idempotencyKey === args?.where?.idempotencyKey) ?? null,
      ),
      findMany: jest.fn(async () => events.map((_row, index) => ({ seq: index + 1 }))),
      create: jest.fn(async (args: any) => {
        events.push(args?.data ?? {});
        return args?.data ?? {};
      }),
    };
    return {
      prisma: withTx({
        orders,
        order_events,
        $runCommandRaw: jest.fn(async () => ({ value: { stateVersion: 2 } })),
        notifications: { create: jest.fn(async () => ({})) },
        users: { findUnique: jest.fn(async () => ({ id: "buyer-1" })) },
        $transaction: (fn: any) => fn(asTransactionHandle({ orders, order_events, $runCommandRaw: jest.fn(async () => ({ value: { stateVersion: 2 } })) })),
      }),
      refundAlreadyIssued: mockRefundAlreadyIssued,
      refundStateAtProvider: async (...a: any[]) => ({ state: await mockRefundState(...a), refundIds: [] }),
      processRefund: mockProcessRefund,
      logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn() },
    };
  };

  const priceAfter = (write: Record<string, any>) =>
    caseHandRefundPrice({
      status: write.refundStatus,
      decisionMinor: 30000,
      settledMinor: write.refundSettledMinor,
      settledBaseMinor: write.refundSettledBaseMinor,
      settledAt: write.refundSettledAt,
      // The case is decided an hour after the refund settled: the decision has to be
      // able to see the money, or the base rule refuses it before the marker is read.
      decidedAt: new Date(new Date(write.refundSettledAt).getTime() + 60 * 60 * 1000),
    });

  it("records the money when the provider already has the refund", async () => {
    const written: any[] = [];
    const deps = sweepDeps(written);
    mockRefundAlreadyIssued.mockResolvedValue("issued");
    mockRefundState.mockResolvedValue("succeeded");

    const outcome = await settlePendingRefund(cancelledRow() as any, deps as any);

    expect(outcome.state).toBe("refunded");
    const settled = written.find((data) => data?.refundStatus === "refunded");
    expect(settled).toBeDefined();
    expect(settled.refundSettledMinor).toBe(30000);
    expect(settled.refundSettledAt).toBeInstanceOf(Date);
    // The base is 0, not null: null reads to the price as a row written before the
    // column existed, which makes the settled 300.00 look like money from before the
    // decision and prices the whole decision as still owed. The cap is cleared in the
    // same write, so a base of 0 is beside no live cap.
    expect(settled.refundSettledBaseMinor).toBe(0);
    expect(priceAfter(settled)).toEqual({ kind: "covered", settledSinceDecisionMinor: 30000 });
  });

  it("records the money when its own retry is the one that settled the refund", async () => {
    const written: any[] = [];
    const deps = sweepDeps(written);
    mockRefundAlreadyIssued.mockResolvedValue("not-issued");
    mockProcessRefund.mockResolvedValue({ refunded: true, message: "refunded" });

    // A row the retry can actually reach: the day-old branch answers "manual" before
    // this one runs, and the retry waits out the backoff from the last attempt.
    const row = cancelledRow({
      updatedAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
      refundLastAttemptAt: new Date(Date.now() - 40 * 60 * 1000),
    });
    const outcome = await settlePendingRefund(row as any, deps as any);

    expect(outcome.state).toBe("refunded");
    const settled = written.find((data) => data?.refundStatus === "refunded");
    expect(settled).toBeDefined();
    expect(settled.refundSettledMinor).toBe(30000);
    expect(priceAfter(settled)).toEqual({ kind: "covered", settledSinceDecisionMinor: 30000 });
  });

  it("raises a marker that is already there instead of assigning the order total", async () => {
    // A row that settled 100.00 earlier and is now closed by the provider's refund of
    // the rest: the marker rises by what moved, so it lands on 300.00 rather than being
    // set to it. Assigning the total here is the bug the marker's own doc describes.
    const written: any[] = [];
    const deps = sweepDeps(written, [], 10000);
    mockRefundAlreadyIssued.mockResolvedValue("issued");
    mockRefundState.mockResolvedValue("succeeded");

    const outcome = await settlePendingRefund(cancelledRow({ refundSettledMinor: 10000 }) as any, deps as any);

    expect(outcome.state).toBe("refunded");
    const settled = written.find((data) => data?.refundStatus === "refunded");
    expect(settled.refundSettledMinor).toEqual({ increment: 20000 });
  });

  it("sends a row refundRecord closed to a person, because it records the outcome and not the money", () => {
    // The trade this guard makes, named here so it is not discovered in production.
    // refundRecord(true, total) is the full-refund writer on four paths (orders.ts:1205,
    // 1244, 1344 and shared.ts:444), and it writes "refunded" with the committed figure
    // and no marker. Before this change a hand payout on one of those rows paid the whole
    // decision over a refund the provider had already made; now it answers unprovable and
    // a person checks at the provider. That is a live path turned into a refusal, on
    // purpose: the row does not know how much of the decision moved, and this function
    // cannot find out.
    const row = refundRecord(true, 300);

    expect(row.refundStatus).toBe("refunded");
    expect((row as any).refundSettledMinor).toBeUndefined();
    expect(
      caseHandRefundPrice({
        status: row.refundStatus,
        decisionMinor: 30000,
        settledMinor: (row as any).refundSettledMinor ?? null,
        settledBaseMinor: row.refundSettledBaseMinor ?? null,
        decidedAt: new Date(Date.now() - 60 * 60 * 1000),
      })
    ).toEqual({ kind: "unprovable" });
  });

  describe("the sweep writes the settlement into the order's own log", () => {
    it("appends what it moved, and the buyer's page stops reading refund_pending", async () => {
      // The defect row 1985 names on this path: the sweep settled the refund and wrote only the order's
      // columns, so the fold the buyer's page reads still said the refund was pending - "we have not
      // been able to confirm this refund yet" over money the provider had already sent back.
      const written: any[] = [];
      const events: any[] = [];
      const deps = sweepDeps(written, events);
      mockRefundAlreadyIssued.mockResolvedValue("issued");
      mockRefundState.mockResolvedValue("succeeded");

      const outcome = await settlePendingRefund(cancelledRow() as any, deps as any);

      expect(outcome).toEqual({ state: "refunded" });
      const settled = events.filter((event) => event.kind === "refund_settled");
      expect(settled).toHaveLength(1);
      // What this write moved - the whole remaining 300.00 - and nothing about a case, because no
      // decision settled this money. The provider named no refund id here, so the event says so.
      expect(settled[0].data).toMatchObject({
        amountMinor: 300_00,
        full: true,
        caseId: null,
        refundKey: null,
      });
      // The sweep's own identity, so it cannot collide with a case's event and a retry appends nothing.
      expect(settled[0].idempotencyKey).toContain("sweep-settled:");

      const at = new Date(settled[0].at);
      const state = deriveOrderState([
        { seq: 1, kind: "order_placed", actorType: "buyer", at, data: null },
        { seq: 2, kind: "payment_settled", actorType: "system", at, data: null },
        { seq: 3, kind: "refund_committed", actorType: "system", at, data: { amountMinor: 300_00 } },
        {
          seq: 4,
          kind: settled[0].kind,
          actorType: settled[0].actorType,
          at,
          data: settled[0].data,
        },
      ]);

      expect(state?.moneyState).toBe("refunded");
      expect(state?.moneyState).not.toBe("refund_pending");
    });

    it("appends nothing when the sweep runs again on a row it already settled", async () => {
      const written: any[] = [];
      const events: any[] = [];
      const deps = sweepDeps(written, events);
      mockRefundAlreadyIssued.mockResolvedValue("issued");
      mockRefundState.mockResolvedValue("succeeded");

      await settlePendingRefund(cancelledRow() as any, deps as any);
      expect(events.filter((event) => event.kind === "refund_settled")).toHaveLength(1);

      // The row is "refunded" now, so the write's compare-and-set matches nothing and the append is
      // never reached: the settlement cannot be recorded twice.
      deps.prisma.orders.updateMany.mockResolvedValue({ count: 0 });
      await settlePendingRefund(cancelledRow({ refundStatus: "refunded" }) as any, deps as any);

      expect(events.filter((event) => event.kind === "refund_settled")).toHaveLength(1);
      // The append ran once, not once per run: a second row would be a second settlement in the
      // log even if a filter above happened to count one kind.
      expect(deps.prisma.order_events.create).toHaveBeenCalledTimes(1);
    });

    it("states the marker form of the key, exactly, when the provider named no refund", async () => {
      // The key's fallback shape, asserted as the whole string: a prefix assertion passes on any
      // suffix, so a later edit that dropped the marker or the amount from it would stay green.
      const written: any[] = [];
      const events: any[] = [];
      const deps = sweepDeps(written, events);
      mockRefundAlreadyIssued.mockResolvedValue("issued");
      mockRefundState.mockResolvedValue("succeeded");

      await settlePendingRefund(cancelledRow() as any, deps as any);

      const settled = events.filter((event) => event.kind === "refund_settled");
      expect(settled).toHaveLength(1);
      expect(settled[0].idempotencyKey).toBe(
        `refund_settled:${ORDER_ID}:sweep-settled:marker:30000:30000`,
      );
    });

    it("keys the event on the provider's refund id when the write counted exactly one", async () => {
      const written: any[] = [];
      const events: any[] = [];
      const deps = sweepDeps(written, events);
      mockRefundAlreadyIssued.mockResolvedValue("issued");
      mockRefundState.mockResolvedValue("succeeded");
      (deps as any).refundStateAtProvider = async () => ({ state: "succeeded", refundIds: ["re_1"] });

      await settlePendingRefund(cancelledRow() as any, deps as any);

      const settled = events.filter((event) => event.kind === "refund_settled");
      expect(settled).toHaveLength(1);
      expect(settled[0].idempotencyKey).toBe(`refund_settled:${ORDER_ID}:sweep-settled:re_1`);
      // One refund is a key, and the event names it.
      expect(settled[0].data.refundKey).toBe("re_1");
    });

    it("names no refund key when the write counted a list of them", async () => {
      // A list is not a key: naming the first would claim this money came from that refund alone.
      const written: any[] = [];
      const events: any[] = [];
      const deps = sweepDeps(written, events);
      mockRefundAlreadyIssued.mockResolvedValue("issued");
      mockRefundState.mockResolvedValue("succeeded");
      (deps as any).refundStateAtProvider = async () => ({ state: "succeeded", refundIds: ["re_1", "re_2"] });

      await settlePendingRefund(cancelledRow() as any, deps as any);

      const settled = events.filter((event) => event.kind === "refund_settled");
      expect(settled).toHaveLength(1);
      expect(settled[0].idempotencyKey).toBe(`refund_settled:${ORDER_ID}:sweep-settled:re_1+re_2`);
      expect(settled[0].data.refundKey).toBeNull();
    });

    it("logs nothing when the settle moved no money, and does not throw", async () => {
      // A row back at "pending" whose marker already stands at the total settles to a zero payout.
      // There is no money fact to record, and an event keyed on figures it did not move would meet
      // its own key on the next sweep and throw - which would make that row throw on every run.
      const written: any[] = [];
      const events: any[] = [];
      const deps = sweepDeps(written, events, 300_00);
      mockRefundAlreadyIssued.mockResolvedValue("issued");
      mockRefundState.mockResolvedValue("succeeded");

      const outcome = await settlePendingRefund(
        cancelledRow({ refundSettledMinor: 300_00 }) as any,
        deps as any,
      );

      expect(outcome).toEqual({ state: "refunded" });
      expect(events.filter((event) => event.kind === "refund_settled")).toHaveLength(0);
    });

    it("claims the row it just settled when it appends the event", async () => {
      // Both halves of the claim: the status this write set and the committed figure it wrote. With
      // the id alone the claim cannot miss on a row this transaction just updated, and the throw
      // that answers a miss would be dead.
      const written: any[] = [];
      const events: any[] = [];
      const deps = sweepDeps(written, events);
      mockRefundAlreadyIssued.mockResolvedValue("issued");
      mockRefundState.mockResolvedValue("succeeded");

      await settlePendingRefund(cancelledRow() as any, deps as any);

      const calls = deps.prisma.orders.updateMany.mock.calls.map((call: any[]) => call[0]);
      const appendClaim = calls[calls.length - 1].where;
      expect(appendClaim).toEqual({
        id: ORDER_ID,
        refundStatus: "refunded",
        refundedMinor: 300_00,
      });
    });
  });
});

// The payout route asks the payment for a drift twice: once outside the transaction, and once inside
// it, because the outside read is a read about a payment that can change before the commit. Both
// arms were unexercised - deleting either left the whole suite green - so these two cases are the
// only thing that tells the inner guard apart from the outer one.
describe("a drift on the payment, asked outside the transaction and again inside it", () => {
  const queuedRow = () => ({
    id: ORDER_ID,
    refundStatus: "manual",
    refundOwedMinor: 30000,
    total: 300,
    refundedMinor: 30000,
    refundSettledMinor: 10000,
    refundAttempts: 1,
    userId: "buyer-1",
    paymentMethod: "Credit Card",
    paymentIntentId: "pi_1",
  });

  it("refuses the payout when the drift lands after the outside guard read a clean payment", async () => {
    // The outer read answers "no drift" and the in-transaction read answers a drift: that is the
    // window this guard exists for, and it is the only arrangement that distinguishes it from the
    // guard above.
    db.orders.findUnique.mockResolvedValue(queuedRow());
    db.payment_drifts.findUnique.mockResolvedValue(null);
    db.__tx.payment_drifts.findUnique.mockResolvedValue({
      clearedAt: null,
      stampedAt: new Date("2026-12-14T09:00:00Z"),
    });
    mockRefundState.mockResolvedValue("none");

    const res = await settle();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json.mock.calls[0][0]).toMatchObject({ message: ORDER_REFUND_UNATTRIBUTED_MESSAGE_WITHOUT_CASE });
    // Nothing moved: no debit, and nothing told the buyer.
    expect(db.ledger_entries.create).not.toHaveBeenCalled();
    expect(db.notifications.create).not.toHaveBeenCalled();
  });

  it("refuses on the payment's own row at the outside guard, with the order column clean", async () => {
    // The outer arm's own case: the payment is drifted when the guard reads it and clean by the time
    // the transaction reads it, so only the outside read can refuse this one.
    db.orders.findUnique.mockResolvedValue(queuedRow());
    db.payment_drifts.findUnique.mockResolvedValue({
      clearedAt: null,
      stampedAt: new Date("2026-12-14T09:00:00Z"),
    });
    db.__tx.payment_drifts.findUnique.mockResolvedValue(null);
    mockRefundState.mockResolvedValue("none");

    const res = await settle();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json.mock.calls[0][0]).toMatchObject({ message: ORDER_REFUND_UNATTRIBUTED_MESSAGE_WITHOUT_CASE });
    expect(db.ledger_entries.create).not.toHaveBeenCalled();
  });

  it("refuses on the order's own column with the payment clean, which is the other arm", async () => {
    db.orders.findUnique.mockResolvedValue({
      ...queuedRow(),
      refundUnattributedAt: new Date("2026-12-14T09:00:00Z"),
    });
    db.payment_drifts.findUnique.mockResolvedValue(null);
    db.__tx.payment_drifts.findUnique.mockResolvedValue(null);
    mockRefundState.mockResolvedValue("none");

    const res = await settle();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json.mock.calls[0][0]).toMatchObject({ message: ORDER_REFUND_UNATTRIBUTED_MESSAGE_WITHOUT_CASE });
    expect(db.ledger_entries.create).not.toHaveBeenCalled();
    expect(db.notifications.create).not.toHaveBeenCalled();
  });
});

// The client the writer is handed has to answer the version write, and this is the case that says so.
// Delete the answer and the two cases above go back to passing on the writer's throw: the cancel
// path's catch turns it into a refusal, so nothing they assert changes.
describe("the client the writer is handed", () => {
  it("answers the version write with the row it wrote", async () => {
    mockRawCommands.length = 0;
    const answer: any = await (prisma as any).$runCommandRaw({
      findAndModify: "orders",
      query: { _id: { $oid: "0123456789abcdef01234599" } },
      update: [{ $set: { stateVersion: { $add: [{ $ifNull: ["$stateVersion", 0] }, 1] } } }],
      new: true,
    });

    expect(answer.value.stateVersion).toBe(1);
    expect(mockRawCommands).toHaveLength(1);
  });
});

describe("the transaction double's rollback", () => {
  it("leaves the row as it was when a write inside the transaction throws", async () => {
    // The branch the reviewer could not reach. Everything above drives transactions that complete,
    // so `rollback` was never called: a double whose new behaviour no case reaches cannot be told
    // from one that does nothing. This case writes to the row inside a transaction and throws after
    // it, which is the shape a real one refuses, and asserts the row is back where it started.
    const { state, apply } = rowStore(paidOrder());
    const before = { row: { ...state.row } };
    rollback = () => {
      undoRuns += 1;
      state.row = { ...before.row };
      state.writes.length = 0;
    };

    await expect(
      prisma.$transaction(async () => {
        apply({ refundStatus: "pending", refundOwedMinor: 0 });
        state.writes.push({ refundStatus: "pending" });
        throw new Error("the write after it failed");
      }),
    ).rejects.toThrow("the write after it failed");

    // The row and the log the case's own undo covers, both back as they were. With the rollback
    // removed this row reads "pending" and the log holds the write that was never committed, which
    // is the half-moved state the wrapper exists to prevent.
    expect(state.row).toEqual(before.row);
    expect(state.writes).toEqual([]);
    expect(undoRuns).toBe(1);
  });

  it("does not run the previous case's undo when this case's transaction throws", async () => {
    // The binding is cleared per case. Left standing, the first case after this one that throws
    // inside a transaction would call the previous case's undo - restoring a store that is out of
    // scope and leaving its own row half-written, which is the defect this wrapper removes,
    // reproduced one case later. The leak is invisible in that row, so it is counted here instead.
    await expect(
      prisma.$transaction(async () => {
        throw new Error("refused");
      }),
    ).rejects.toThrow("refused");
    expect(undoRuns).toBe(0);
  });
});

describe("an unverified row, settled by a person who read the provider", () => {
  // The route establishes the read itself: the acknowledgement is a record that the person looked,
  // not permission to skip the provider question. Three provider answers, three behaviours, and the
  // two refusals must not share a sentence.
  const unverifiedRow = {
    id: ORDER_ID,
    status: "Cancelled",
    refundStatus: "unverified",
    refundOwedMinor: 30000,
    total: 300,
    refundedMinor: 30000,
    refundSettledMinor: 0,
    refundAttempts: 1,
    userId: "buyer-1",
    paymentMethod: "Credit Card",
    paymentIntentId: "pi_1",
  };

  const settleAcknowledged = async () => {
    const res = makeRes();
    await settleManualOrderRefund(
      {
        params: { orderId: ORDER_ID },
        user: { id: "admin-1" },
        body: { reference: "vodafone-1", acknowledgeUnverified: true },
      } as any,
      res,
      jest.fn(),
    );
    return res;
  };

  it("refuses an unverified row without the acknowledgement, and names the control that reads it", async () => {
    db.orders.findUnique.mockResolvedValue({ ...unverifiedRow });

    const res = await settle();

    expect(res.status).toHaveBeenCalledWith(409);
    const message = String(res.json.mock.calls[0][0]?.message ?? "");
    // The sentence names a control a person can see - the queue's own label - rather than the field
    // the screen posts. A refusal that names only a field tells the person nothing they can act on:
    // the field name exists nowhere they can read it.
    //
    // The control it names is the provider-only read, not the recording control. This case used to
    // require "Confirm, then record it", which on an unverified row tells a person to record a payout
    // before anyone has read the provider - and leaves the one control that can change the answer,
    // "Check provider refund", unnamed. Second pass over the same sentence;
    // admin-refund-queue.spec.ts and unverified-settle-refusal-copy.spec.ts carry the other two
    // halves of it.
    expect(message).toContain("Check provider refund");
    expect(message).not.toContain("Confirm, then record it");
    // The pointer is gone. The sentence is printed on the refund queue itself, so naming "the refund
    // queue" sent a person back to the screen they were already on; what it keeps is the fact the row
    // is still there. This is the second case in the repo that pinned the pointer rather than the fact
    // - admin-refund-queue.spec.ts carried the first.
    expect(message).not.toContain("refund queue");
    expect(message).toContain("still in the queue");
    expect(message).not.toContain("acknowledgeUnverified");
    // Nothing was paid and nothing was read: the refusal comes before the provider question.
    expect(mockRefundState).not.toHaveBeenCalled();
    expect(db.ledger_entries.create).not.toHaveBeenCalled();
  });

  it("settles when the provider says no refund was sent", async () => {
    db.orders.findUnique.mockResolvedValue({ ...unverifiedRow });
    mockRefundState.mockResolvedValue("none");

    const res = await settleAcknowledged();

    expect(mockRefundState).toHaveBeenCalled();
    expect(db.ledger_entries.create).toHaveBeenCalled();
    expect(res.json.mock.calls[0][0]).toMatchObject({ settled: true });
    // The audit fact, not the permission: an auditor reading the ledger can tell this payout from
    // an ordinary manual settle without reconstructing the provider call.
    const entry = db.ledger_entries.create.mock.calls[0][0].data;
    expect(String(entry.memo ?? "")).toContain("provider could not be read for");
    // And the person's own reference is untouched by it.
    expect(entry.reference).toBe("vodafone-1");
  });

  it("refuses when the provider could not be read, and leaves the row to the sweep", async () => {
    db.orders.findUnique.mockResolvedValue({ ...unverifiedRow });
    mockRefundState.mockImplementation(async () => {
      throw new Error("provider down");
    });

    const res = await settleAcknowledged();

    expect(res.status).toHaveBeenCalledWith(409);
    const message = String(res.json.mock.calls[0][0]?.message ?? "");
    expect(message).toContain("keeps asking the provider");
    expect(db.ledger_entries.create).not.toHaveBeenCalled();
  });

  it("refuses when the provider has the refund and has not paid it out, with a different sentence", async () => {
    db.orders.findUnique.mockResolvedValue({ ...unverifiedRow });
    mockRefundState.mockResolvedValue("inflight");

    const res = await settleAcknowledged();

    expect(res.status).toHaveBeenCalledWith(409);
    const message = String(res.json.mock.calls[0][0]?.message ?? "");
    expect(message).toContain("has not paid it out yet");
    // The two refusals must not share a sentence: one points at the live refund, the other at the
    // sweep. A person sent here by the escalation has to be told which happened.
    expect(message).not.toContain("keeps asking the provider");
    expect(db.ledger_entries.create).not.toHaveBeenCalled();
  });

  it("refuses an unverified row with no provider to ask, whatever the acknowledgement says", async () => {
    // The provider read and both of its refusals sit inside `if (couldHaveProviderRefund)`, so a row
    // with no payment intent would reach the payout with nobody asked and an acknowledgement of
    // nothing. No writer produces that row today - this is the guard that keeps the route from
    // being where a future writer finds out.
    db.orders.findUnique.mockResolvedValue({ ...unverifiedRow, paymentIntentId: null });

    const res = await settleAcknowledged();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(String(res.json.mock.calls[0][0]?.message ?? "")).toContain("no payment provider to ask");
    expect(mockRefundState).not.toHaveBeenCalled();
    expect(db.ledger_entries.create).not.toHaveBeenCalled();
  });
});
describe("a row whose chargeback loss is already recorded (row 1298)", () => {
  // The row the queue lists and nothing could end: the loss is recorded, so the lost-chargeback
  // close refuses it (its stamp is gone), the settle route refused it (a lost chargeback blocks a
  // hand payout), and the 24-hour flip only moved it. The exit is this route, behind a confirmation
  // that names the loss - the figure the order records, and no other.
  const lostRow = {
    id: ORDER_ID,
    status: "Cancelled",
    refundStatus: "pending",
    refundOwedMinor: 20000,
    refundSettledMinor: 0,
    refundAttempts: 4,
    total: 300,
    refundedMinor: 20000,
    userId: "buyer-1",
    paymentMethod: "Credit Card",
    paymentIntentId: "pi_1",
    needsReconciliationAt: null,
    reconciliationReason: "a chargeback on this payment",
    reconciliationKind: "dispute",
    chargebackLostAt: new Date("2026-12-19T10:00:00Z"),
    chargebackLostMinor: 20000,
    chargebackDisputeId: "dp_1",
    refundUnattributedAt: null,
  };

  const settleWith = async (body: Record<string, any>) => {
    const res = makeRes();
    const next = jest.fn();
    await settleManualOrderRefund(
      { params: { orderId: ORDER_ID }, user: { id: "admin-1" }, body } as any,
      res,
      next,
    );
    (res as any).next = next;
    return res;
  };

  it("refuses without the figure, and the sentence names the control and the number", async () => {
    db.orders.findUnique.mockResolvedValue({ ...lostRow });

    const res = await settleWith({ reference: "vodafone-1" });

    expect(res.status).toHaveBeenCalledWith(409);
    const message = String(res.json.mock.calls[0][0]?.message ?? "");
    expect(message).toContain("chargebackLossMinor as 20000");
    expect(message).toContain("Nothing was written");
    // Nothing was written: no claim, no ledger row, no notice.
    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(db.ledger_entries.create).not.toHaveBeenCalled();
  });

  it("refuses a figure that is not the one on the order", async () => {
    db.orders.findUnique.mockResolvedValue({ ...lostRow });

    const res = await settleWith({ chargebackLossMinor: 30000 });

    expect(res.status).toHaveBeenCalledWith(409);
    expect(String(res.json.mock.calls[0][0]?.message ?? "")).toContain("chargebackLossMinor as 20000");
    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });

  it("closes the row on the loss when the figure is named: nothing sent, status kept", async () => {
    db.orders.findUnique.mockResolvedValue({ ...lostRow });

    const res = await settleWith({ chargebackLossMinor: 20000 });

    expect(res.status).toHaveBeenCalledWith(200);
    const payload = res.json.mock.calls[0][0];
    expect(payload).toMatchObject({
      settled: true,
      amountMinor: 0,
      closedAsChargebackLoss: true,
      chargebackLossMinor: 20000,
    });

    const claim = db.orders.updateMany.mock.calls
      .map((call: any[]) => call[0])
      .find((args: any) => args?.data && "refundOwedMinor" in args.data);
    expect(claim).toBeTruthy();
    // The status is left where it was: "refunded" would price this row as a full refund on the
    // seller's side while the chargeback debit already carries the loss, and the seller would be
    // debited twice for one payment.
    expect(claim.data.refundStatus).toBe("pending");
    expect(claim.data.refundOwedMinor).toBeNull();
    expect(claim.data.refundSettledBaseMinor).toBeNull();
    expect(String(claim.data.refundNote)).toContain("already returned");
    expect(claim.data).not.toHaveProperty("refundedMinor");
    // Nothing was sent, so there is no payout to record. The buyer IS told, and that is the
    // decision: the remainder is between them and their bank, and a decision nobody is told is not
    // one the buyer can act on. This case used to assert the opposite, on the reasoning that a close
    // has no money to describe - true of the copy that carries an amount, and the close now sends its
    // own sentence instead of none.
    expect(db.ledger_entries.create).not.toHaveBeenCalled();
    expect(db.notifications.create).toHaveBeenCalledTimes(1);
    const told = db.notifications.create.mock.calls[0][0].data;
    expect(String(told.message)).toContain("bank");
    expect(String(told.message)).not.toMatch(/\d/);
    // And it is the buyer's, which is the audience decision this sentence carries: the person who
    // paid is told what their bank returned, and nobody else is. The seller hears about this money
    // from their wallet as a chargeback, and the notice is addressed to the buyer the order names.
    expect(told.receiverId).toBe("buyer-1");
    expect(told.redirect_link).toBe(`/order/${ORDER_ID}`);
    // One notice, and no second audience: a close that paid nobody must not announce anything to
    // the shop, and the arm beside it (the payout copy) is the only other writer on this route.
    expect(db.notifications.create).toHaveBeenCalledTimes(1);
  });

  // Row 1298's second limit, measured rather than assumed: the row's reopening said a COD or
  // manual-bank row may have no exit because the non-card rails answer `unknown` where a card rail
  // answers `none` or `succeeded`. The close on the loss does not ask the provider at all - it reads
  // the loss and the figure the person names - so a cash row closes the same way, and this is the
  // case that says so rather than a comment claiming it.
  it("closes a cash row on the loss too, because this close asks no provider", async () => {
    db.orders.findUnique.mockResolvedValue({
      ...lostRow,
      paymentMethod: "Cash on Delivery",
      paymentIntentId: null,
    });

    const res = await settleWith({ chargebackLossMinor: 20000 });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json.mock.calls[0][0]).toMatchObject({
      settled: true,
      amountMinor: 0,
      closedAsChargebackLoss: true,
      chargebackLossMinor: 20000,
    });
  });

  it("still refuses a dispute that is only open", async () => {
    // 1281's refusal is the guard this cut must not go around: an open dispute may still be won,
    // and recording a loss on it would write off money the bank may hand back.
    db.orders.findUnique.mockResolvedValue({
      ...lostRow,
      chargebackLostAt: null,
      chargebackLostMinor: null,
      needsReconciliationAt: new Date("2026-12-19T09:00:00Z"),
    });

    const res = await settleWith({ chargebackLossMinor: 20000 });

    expect(res.status).toHaveBeenCalledWith(409);
    expect(String(res.json.mock.calls[0][0]?.message ?? "")).toContain("chargeback dispute");
    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });

  it("leaves the loss and the note on the row, so the order page still reads them", async () => {
    // The reviewer's gap: the row leaves the queue on a note and a cleared cap, and nothing proved
    // that a closed-with-loss row is still readable afterwards. The order page reads the order's own
    // columns, so the case applies the close's write to the row the route read and reads them back.
    db.orders.findUnique.mockResolvedValue({ ...lostRow });

    const res = await settleWith({ chargebackLossMinor: 20000 });
    expect(res.status).toHaveBeenCalledWith(200);

    const claim = db.orders.updateMany.mock.calls
      .map((call: any[]) => call[0])
      .find((args: any) => args?.data && "refundOwedMinor" in args.data);
    // What the write does not touch is the point: the loss is the record that this payment was taken
    // back, and the close has no business clearing it.
    expect(claim.data).not.toHaveProperty("chargebackLostAt");
    expect(claim.data).not.toHaveProperty("chargebackLostMinor");
    expect(claim.data).not.toHaveProperty("chargebackDisputeId");

    const after = { ...lostRow, ...claim.data };
    expect(after.chargebackLostMinor).toBe(20000);
    expect(after.chargebackLostAt).toEqual(lostRow.chargebackLostAt);
    expect(String(after.refundNote)).toContain("200.00 EGP");
    expect(after.refundOwedMinor).toBeNull();
    // The status the row had is still the status it has: the order page's money line reads it, and
    // "refunded" would say the platform sent money the bank returned.
    expect(after.refundStatus).toBe("pending");
  });

  it("plans no seller reversal on the close arm, because nothing moved", async () => {
    // What makes the close safe. The seller's debit for this payment is the chargeback entry the
    // dispute handler wrote; a refund reversal planned on top of it would debit the seller twice for
    // one payment. The flag is the only thing that suppresses it, so the case pins the flag rather
    // than the absence of a ledger row: flipping `refundSettled` to true here has to make this red.
    const ledger = require("../../apps/order-service/src/utils/seller-ledger-write");
    db.orders.findUnique.mockResolvedValue({ ...lostRow });

    const res = await settleWith({ chargebackLossMinor: 20000 });
    expect(res.status).toHaveBeenCalledWith(200);

    const inside = mockSyncInTransaction.mock.calls.map((call: any[]) => call[2]).filter(Boolean);
    expect(inside.some((opts: any) => opts.refundSettled === false)).toBe(true);
    expect(inside.some((opts: any) => opts.refundSettled === true)).toBe(false);
    const quiet = ledger.syncSellerLedgerQuietly.mock.calls.map((call: any[]) => call[2]).filter(Boolean);
    expect(quiet.some((opts: any) => opts.refundSettled === false)).toBe(true);
    expect(quiet.some((opts: any) => opts.refundSettled === true)).toBe(false);
    // And nothing was sent, so there is no payout row to write.
    expect(db.ledger_entries.create).not.toHaveBeenCalled();
  });

  it("closes on the loss instead of paying the part the loss does not cover", async () => {
    // A partial chargeback: the bank took 200.00 of a 300.00 refund. This case used to assert that
    // the route paid the remaining 100.00. It does not any more, and that is the decision: a lost
    // chargeback closes on its loss and sends nothing, and the remainder is between the buyer and
    // their bank. The remainder is still named - in the note, which is where a person reads it.
    db.orders.findUnique.mockResolvedValue({
      ...lostRow,
      refundOwedMinor: 30000,
      refundedMinor: 30000,
    });

    const res = await settleWith({ chargebackLossMinor: 20000, reference: "vodafone-1" });

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json.mock.calls[0][0]).toMatchObject({
      settled: true,
      amountMinor: 0,
      closedAsChargebackLoss: true,
    });
    expect(db.ledger_entries.create).not.toHaveBeenCalled();
    const claim = db.orders.updateMany.mock.calls
      .map((call: any[]) => call[0])
      .find((args: any) => args?.data && "refundOwedMinor" in args.data);
    expect(String(claim?.data?.refundNote)).toContain("is not being sent");
  });
});

describe("row 1529: a hand payout is recorded with the reference the transfer carries", () => {
  // The reference is the only thing on the record that ties the ledger row to the transfer that left
  // through a bank, a wallet or a counter. The rule and its sentence live in
  // packages/utils/hand-payout-reference.ts, one definition for both doors that record a hand payout:
  // this route and the case route. The arm is the one that pays somebody - a row whose owed figure is
  // positive - and the loss-close arm above it needs no reference because it sends nothing.
  const owedRow = {
    id: ORDER_ID,
    status: "Cancelled",
    refundStatus: "manual",
    refundOwedMinor: 30000,
    refundSettledMinor: 0,
    refundAttempts: 1,
    total: 300,
    refundedMinor: 30000,
    userId: "buyer-1",
    paymentMethod: "Credit Card",
    paymentIntentId: "pi_1",
  };

  const settleWithBody = async (body: Record<string, any>) => {
    const res = makeRes();
    const next = jest.fn();
    await settleManualOrderRefund(
      { params: { orderId: ORDER_ID }, user: { id: "admin-1" }, body } as any,
      res,
      next,
    );
    (res as any).next = next;
    return res;
  };

  it("refuses a payout with no reference, before anything is written", async () => {
    db.orders.findUnique.mockResolvedValue({ ...owedRow });
    mockRefundState.mockResolvedValue("none");

    const res = await settleWithBody({});

    expect(res.status).toHaveBeenCalledWith(HAND_PAYOUT_REFERENCE_REQUIRED.code);
    const payload = res.json.mock.calls[0][0];
    // The reason and the sentence are the package's, so a reader of the refusal and a reader of the
    // code cannot be told two different things.
    // sendApiError puts the caller's details under `details`, so the reason a client can switch on is
    // there rather than at the top level.
    expect(payload.details.reason).toBe(HAND_PAYOUT_REFERENCE_REQUIRED.reason);
    expect(String(payload.message)).toBe(HAND_PAYOUT_REFERENCE_REQUIRED.message);
    // The half of the sentence that exists because the person reading it has usually already sent the
    // money: an instruction to record the settlement reads, to someone holding a transfer they just
    // made, as "the send failed".
    expect(String(payload.message)).toContain("do not send it again");
    // Nothing written: no claim on the row, no ledger row, no notice.
    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(db.ledger_entries.create).not.toHaveBeenCalled();
  });

  it("records the reference the transfer carries, cut at the package's 200 characters", async () => {
    db.orders.findUnique.mockResolvedValue({ ...owedRow });
    mockRefundState.mockResolvedValue("none");

    const res = await settleWithBody({ reference: "v".repeat(250) });

    expect(res.status).toHaveBeenCalledWith(200);
    const entry = db.ledger_entries.create.mock.calls
      .map((call: any[]) => call[0]?.data)
      .find((data: any) => data?.reference !== undefined);
    // Cut, not refused: a reference long enough to hold a bank line's own text is kept to the length
    // the column and the readers agree on, and the first 200 characters are the ones that identify the
    // transfer.
    expect(entry?.reference).toBe("v".repeat(200));
    // The cap is the package's number, not one this route keeps. A second literal here is how the two
    // doors that record a hand payout would drift.
    expect(HAND_PAYOUT_REFERENCE_MAX).toBe(200);
  });

  // What this pair deliberately does not pin: whether the cap counts padding or the trimmed text. A
  // reference of 250 characters wrapped in spaces is stored as its first 200 trimmed characters today,
  // and a case here would freeze which of the two the cap measures - an implementation detail the row
  // is not about, and one that a later change to the trim (a reference with an internal newline, say)
  // would red for no reason. The rule's own spec covers the trim where it belongs.
});
