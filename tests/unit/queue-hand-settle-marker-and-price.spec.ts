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
const { readFileSync } = require("fs");
const { join } = require("path");
const { resetRawCommandDoubles } = require("../helpers/raw-command");

jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("node-cron", () => ({
  __esModule: true,
  default: { schedule: jest.fn(() => ({ stop: jest.fn(), start: jest.fn() })) },
}));

const mockRedis = { get: jest.fn(), set: jest.fn(), del: jest.fn(), ttl: jest.fn() };
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: mockRedis }));

jest.mock("@packages/libs/prisma", () => {
  const client: any = {
    // Declared, not defaulted: the drift reads and writes are on the payment, and a double without
    // the member is a TypeError rather than a silent empty answer.
    payment_drifts: { findUnique: jest.fn(async () => null), findMany: jest.fn(async () => []), upsert: jest.fn(async () => ({})), updateMany: jest.fn(async () => ({ count: 1 })) },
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
    // The raise appends its own event inside the transaction, so the double has to carry the log
    // and the sequence read that goes with it - without them the real writer throws rather than
    // writing, which is how this double first answered the identity cases.
    order_events: {
      findUnique: jest.fn(async () => null),
      findFirst: jest.fn(async () => null),
      findMany: jest.fn(async () => []),
      create: jest.fn(async (args: any) => args?.data ?? {}),
    },
    // The event writer advances the row's own version with a raw command and refuses an answer
    // that holds none. The rows this file models carry no stateVersion, so the writer computes 1
    // and the pipeline's answer for a row with no version is 1 - a counter that climbed past the
    // read made the first write of the one case that appends look like another writer's move.
    $runCommandRaw: jest.fn(async () => ({ value: { stateVersion: 1 }, ok: 1 })),
  };
  client.$transaction = (fn: any) => fn(require("../helpers/interactive-transaction-fixture").transactionView(client));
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
  // The settle route reads the provider's refund ids with the state now, so the double answers
  // the richer shape from the same fn: a case that says "the provider sent it" still says it once.
  refundAtProvider: async (...a: any[]) => ({ state: await mockRefundState(...a), refundIds: [] }),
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
  // The raw command's store lives as long as this file's mocked client, so it starts each case
  // where that case's row is: the writer refuses a reply that is not the number its own read computed.
  resetRawCommandDoubles();
  jest.clearAllMocks();
  // `clearAllMocks` empties the call log and leaves a queued `...Once` answer in place, so a case that
  // rejects the ledger insert once could hand its answer to the next case - the hazard
  // `scripts/check-once-queue-hygiene.js` counts. Reset that mock, which empties the queue and drops
  // the implementation the line below puts back.
  db.ledger_entries.create.mockReset();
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

describe("the movement the queue's hand settle records", () => {
  // The route asks the provider what is on the intent and raises the marker by what it finds.
  // When the provider answers with no refund id - which is the shape of an answer that names
  // the state and not the refunds - the raise used to record the figure and nothing about it,
  // so the marker's list was partial and a reader could not tell what the figure counted.
  const pushedMovements = (writes: any[]) =>
    writes.map((write) => write.data?.refundSettledMovements?.push).filter(Array.isArray).flat();

  it("records the amount and the figure it landed on when the provider names no refund", async () => {
    const { state, apply } = rowStore(queuedRow({ paymentIntentId: "pi_1" }));
    db.orders.findUnique.mockResolvedValue({ ...state.row });
    db.orders.updateMany.mockImplementation(async ({ where, data }: any) => {
      if (!matches(where, state.row)) return { count: 0 };
      apply(data);
      state.writes.push({ where, data });
      return { count: 1 };
    });
    // The provider says the money is back and names no refund: the identity has to come from
    // the payment and the figure, not from an id list that is empty.
    mockRefundState.mockResolvedValue("succeeded");

    const res = await settle();

    expect(res.json.mock.calls[0][0]).toEqual({ settled: true, providerRefund: true, amountMinor: 30000 });
    // The entry names the payment the money moved on, and this is the case that proves it: the
    // provider named no refund, so the id list is empty and the payment plus the figure is the
    // only identity a failure can be checked against. Before the raise forwarded the payment it
    // already held, this entry carried null and a failure could not identify it at all.
    expect(pushedMovements(state.writes)).toEqual([
      { refundId: null, amountMinor: 30000, landedMinor: 30000, paymentIntentId: "pi_1" },
    ]);
    expect(state.row.refundSettledMinor).toBe(30000);
  });

});

describe("what the queue's hand settle puts on the order's own log (row 3839)", () => {
  // The arm wrote the columns and the ledger row and appended nothing, so the money was recorded
  // twice and neither record was the order's history - the one place a buyer reads it. The case
  // door appends both facts for the same movement (the commitment through `recordRefundMovementIn`,
  // the settlement through `recordOrderEventIn`), and these cases hold this arm to the same shape.
  const appended = () => db.order_events.create.mock.calls.map((call: any) => call[0].data);

  const driveRow = (row: Record<string, any>) => {
    const { state, apply } = rowStore(row);
    db.orders.findUnique.mockResolvedValue({ ...state.row });
    db.orders.updateMany.mockImplementation(async ({ where, data }: any) => {
      if (!matches(where, state.row)) return { count: 0 };
      apply(data);
      state.writes.push({ where, data });
      return { count: 1 };
    });
    return state;
  };

  it("appends the settlement with the figure the marker moved, and claims it on what this write left", async () => {
    const state = driveRow(queuedRow());

    const res = await settle();

    expect(res.json.mock.calls[0][0]).toEqual({ settled: true, amountMinor: 30000 });
    const events = appended();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      orderId: ORDER_ID,
      kind: "refund_settled",
      actorType: "admin",
      actorId: "admin-1",
      // The movement, the two facts a reader needs to price it, and nothing about a case or a
      // provider refund: neither carried this money.
      data: { amountMinor: 30000, full: true, caseId: null, refundKey: null },
    });
    // One hand payout, one identity: the ledger row's own key, so a retry finds this event rather
    // than appending a second one.
    expect(events[0].idempotencyKey).toContain(`order-hand-refund-${ORDER_ID}-settled`);
    // The append's claim is the state the write above left, and the row store above is what
    // evaluates it: a claim naming the status or the marker this write did not set matches nothing
    // here, the append answers 0, and the route refuses instead of answering 200.
    const claim = state.writes[state.writes.length - 1];
    expect(claim.where).toMatchObject({ id: ORDER_ID, refundStatus: "refunded", refundSettledMinor: 30000 });
    expect(claim.data.stateProjection).toBeDefined();
  });

  it("records the movement, not the money the row has already had back", async () => {
    // 200 came back at the provider and 100 is still owed: the payout is 100 and the marker ends at
    // the 300 that has moved in total. The event's figure is the movement, because the fold sums
    // movements - a second copy of the total would double the money on the log.
    const state = driveRow(queuedRow({ refundOwedMinor: 10000, refundedMinor: 30000, refundSettledMinor: 20000 }));

    await settle();

    expect(appended()).toHaveLength(1);
    expect(appended()[0].data).toMatchObject({ amountMinor: 10000, full: true });
    expect(state.row.refundSettledMinor).toBe(30000);
  });

  it("does not fold a part payout as a refunded order", async () => {
    // A 100 payout on a 300 order: the money moved, and the order is not refunded. The flag is read
    // off the marker this write leaves against the total, which is what the fold turns into the
    // buyer's "partly refunded" sentence.
    driveRow(queuedRow({ refundOwedMinor: 10000, refundedMinor: 10000, total: 300 }));

    await settle();

    expect(appended()).toHaveLength(1);
    expect(appended()[0].data).toMatchObject({ amountMinor: 10000, full: false });
  });

  it("appends the commitment only where this write is what records the amount", async () => {
    // A cancellation-sourced row is queued with a cap and no committed figure, so the fill above is
    // a rise in the order's committed money and the log has to hear about it as well as the
    // settlement. On a row that already carries the figure the writer that put it there owns that
    // event, and a second one here would count the same money twice in the fold.
    const filled = driveRow(queuedRow({ refundedMinor: undefined }));

    await settle();

    expect(appended().map((event: any) => [event.kind, event.data?.amountMinor])).toEqual([
      ["refund_committed", 30000],
      ["refund_settled", 30000],
    ]);
    expect(filled.row.refundedMinor).toBe(30000);
  });

  it("appends nothing when nothing was owed, because no money moved", async () => {
    driveRow(queuedRow({ refundOwedMinor: null, refundSettledMinor: 30000 }));

    const res = await settle();

    expect(res.json.mock.calls[0][0]).toEqual({ settled: true, amountMinor: 0 });
    expect(appended()).toEqual([]);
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

describe("a close on a loss that did not cover the order", () => {
  // 300 promised, the bank returned 100 directly. The owner's decision is that this row closes on
  // its loss and sends nothing - the remainder is between the buyer and their bank - so the close
  // must not fall through to the hand-payout arm that pays the remainder. Every assertion below is
  // one way that arm could still be reached.
  const partCoveredRow = () =>
    queuedRow({
      refundStatus: "manual",
      refundOwedMinor: 30000,
      refundedMinor: 30000,
      refundSettledMinor: null,
      chargebackLostAt: new Date("2026-12-01T00:00:00Z"),
      chargebackLostMinor: 10000,
      // The number the buyer's notice prints, so the two paths that speak this sentence are pinned
      // against a row that carries one.
      orderNumber: "ORD-2201",
    });

  const drive = (row: Record<string, any>) => {
    const { state, apply } = rowStore(row);
    db.orders.findUnique.mockImplementation(async () => ({ ...state.row }));
    db.orders.updateMany.mockImplementation(async ({ where, data }: any) => {
      if (!matches(where, state.row)) return { count: 0 };
      apply(data);
      state.writes.push({ where, data });
      return { count: 1 };
    });
    return state;
  };

  const press = async (body: Record<string, any>) => {
    const res = makeRes();
    await settleManualOrderRefund(
      { params: { orderId: ORDER_ID }, user: { id: "admin-1" }, body } as any,
      res,
      jest.fn(),
    );
    return res;
  };

  const appended = () => db.order_events.create.mock.calls.map((call: any) => call[0].data);

  it("closes the row on the loss, sends nothing, and never reaches the paying arm", async () => {
    const state = drive(partCoveredRow());

    const res = await press({ chargebackLossMinor: 10000 });

    expect(res.json.mock.calls[0][0]).toMatchObject({ settled: true, amountMinor: 0, closedAsChargebackLoss: true });
    // The money that moved: nothing. The marker stands where it was, the status stands, and the
    // owed figure is cleared because the close is the end of this row.
    expect(state.row.refundSettledMinor).toBeNull();
    expect(state.row.refundStatus).toBe("manual");
    expect(state.row.refundOwedMinor).toBeNull();
    // The note carries the three figures: promised, returned, not sent.
    expect(String(state.row.refundNote)).toContain("promised 300.00 EGP");
    expect(String(state.row.refundNote)).toContain("returned 100.00 EGP");
    expect(String(state.row.refundNote)).toContain("200.00 EGP is not being sent");
    // The paying arm, in each of the ways it announces itself.
    expect(db.ledger_entries.create).not.toHaveBeenCalled();
    expect(appended().map((event: any) => event?.kind)).not.toContain("refund_settled");
    expect(state.writes.some((write: any) => "refundedMinor" in (write.data ?? {}))).toBe(false);
    expect(state.row.refundedMinor).toBe(30000);
  });

  it("tells the buyer on the hand path with the copy the close uses, so the two paths cannot drift", async () => {
    // The positive control for the close's own buyer notice. The close and this path say the same
    // thing from one function; if that function is renamed, or this path stops calling it, the
    // close's case still passes while proving nothing - which is why the seam is pinned here too.
    const { chargebackLossClosedBuyerCopy } = require("../../apps/order-service/src/utils/chargeback-buyer-copy");
    const { refundStillOwedMinor } = require("../../packages/utils/order-status");
    const state = drive(partCoveredRow());
    const owed = refundStillOwedMinor(state.row);

    await press({ chargebackLossMinor: 10000 });

    const notices = db.notifications.create.mock.calls.map((call: any) => call[0].data);
    const closed = notices.find((notice: any) => notice.title === chargebackLossClosedBuyerCopy(owed).title);
    expect(closed).toBeDefined();
    expect(closed.message).toBe(chargebackLossClosedBuyerCopy(owed, state.row.orderNumber).message);
    expect(closed.message).toContain("order ORD-2201");
    expect(closed.receiverId).toBe(state.row.userId);
  });

  it("leaves both readers answering nothing owed while the loss stands, and the remainder again when it is handed back", async () => {
    const { outstandingRefundMinor } = require("../../packages/utils/cancel-refusal");
    const { refundStillOwedMinor } = require("../../packages/utils/order-status");
    const state = drive(partCoveredRow());

    await press({ chargebackLossMinor: 10000 });

    const closed = {
      totalMinor: 30000,
      total: 300,
      refundStatus: "manual",
      refundSettledMinor: null,
      chargebackLostMinor: state.row.chargebackLostMinor,
      chargebackLossClosedAt: state.row.chargebackLossClosedAt,
    };
    expect(closed.chargebackLossClosedAt).toBeInstanceOf(Date);
    expect(outstandingRefundMinor(closed)).toBe(0);
    expect(refundStillOwedMinor(closed)).toBe(0);

    // The bank hands the loss back: the win arm clears the figure and leaves the stamp, so a reader
    // that asked the stamp alone would answer "nothing owed" on the one row that owes it all again.
    const reversed = { ...closed, chargebackLostMinor: null };
    expect(outstandingRefundMinor(reversed)).toBe(30000);
    expect(refundStillOwedMinor(reversed)).toBe(30000);
  });

  it("says the three figures on the row, before the press", () => {
    // The row is where the person decides, and it used to say "nothing is owed" while the bank had
    // taken part of the payment and the rest would not be sent. The decision is that the remainder
    // stays visible, so the sentence names all three: promised, returned, and not sent.
    const { refundReason } = require("../../apps/admin-ui/src/utils/refund-queue");
    const sentence = refundReason({
      id: "o1",
      settleKind: "close_chargeback_loss",
      chargebackLossMinor: 10000,
      refundedMinor: 30000,
      chargebackCloseFigures: { promisedMinor: 30000, lossMinor: 10000, notSentMinor: 20000 },
      handPayoutBlocked: null,
    });
    expect(sentence).toContain("300.00 EGP");
    expect(sentence).toContain("100.00 EGP");
    expect(sentence).toContain("200.00 EGP");
    expect(sentence).not.toContain("nothing is owed");
  });

  it("says the three figures on a row that also carries the blocked sentence", () => {
    // The row a lost chargeback actually produces: the server sets `handPayoutBlocked` on it, and the
    // reason function used to return that sentence first. So the figures never reached the screen at
    // all - the person read "nothing is owed on this row" and the sentence that names the remainder
    // was unreachable. The case above hands `handPayoutBlocked: null`, which is why it stayed green.
    const { refundReason } = require("../../apps/admin-ui/src/utils/refund-queue");

    const sentence = refundReason({
      id: "o1",
      settleKind: "close_chargeback_loss",
      chargebackLossMinor: 10000,
      refundedMinor: 30000,
      chargebackCloseFigures: { promisedMinor: 20000, lossMinor: 10000, notSentMinor: 10000 },
      handPayoutBlocked:
        "The bank already took this payment back, so nothing is owed on this row and no refund is sent from here. Recording the loss closes it: the order keeps the loss named.",
      handPayoutBlockedLost: true,
    });

    expect(sentence).toContain("200.00 EGP");
    expect(sentence).toContain("100.00 EGP");
    expect(sentence).toContain("will not be sent");
    expect(sentence).not.toContain("nothing is owed");
  });

  it("prices the promised figure from the price, not from what the row has committed", () => {
    // 300 promised, 100 settled, 50 returned by the bank. `refundedMinor` carries the whole 300 the
    // row committed, so a reader of that column would answer 0 promised and 0 not sent - the close
    // would say the order owed nothing while 200 was still outstanding, which is the shape the note
    // exists to prevent. This is the arithmetic behind the sentence, and nothing measured it: the
    // sentence case below is handed its figures as a literal, so a one-unit change to the third
    // figure here reds this case and left 247 others green.
    const { chargebackCloseFiguresOf } = require("../../packages/utils/chargeback-close-copy");

    const figures = chargebackCloseFiguresOf({
      total: 300,
      refundedMinor: 30000,
      refundSettledMinor: 10000,
      chargebackLostMinor: 5000,
    });

    expect(figures).toEqual({ promisedMinor: 20000, lossMinor: 5000, notSentMinor: 15000 });
    // Named as well as totalled: the two numbers a commitment-based reading would have produced.
    expect(figures.promisedMinor).not.toBe(30000);
    expect(figures.notSentMinor).not.toBe(30000);
  });

  it("says nothing is left to send when the bank returned the whole promise", () => {
    // The other branch, and the one a partial-only case would leave unmeasured: the loss covers what
    // the order promised, so there is no remainder to name and the note must not print one.
    const { chargebackCloseFiguresOf, chargebackClosedOrderNote } = require("../../packages/utils/chargeback-close-copy");

    const figures = chargebackCloseFiguresOf({
      total: 300,
      refundedMinor: 30000,
      refundSettledMinor: 10000,
      chargebackLostMinor: 20000,
    });

    expect(figures).toEqual({ promisedMinor: 20000, lossMinor: 20000, notSentMinor: 0 });
    const note = chargebackClosedOrderNote(figures);
    expect(note).toContain("returned all of it");
    expect(note).toContain("200.00 EGP");
    expect(note).not.toContain("is not being sent");
    expect(note).not.toContain("is not owed");
  });

  it("says what happened on a part-covered row, and does not call the remainder unowed", () => {
    // The contradiction the note carried: it opened by saying the refund was not owed and then named
    // a figure that was not being sent, on a row where 200 of 300 was owed. What happened is the
    // claim; the figures are the record.
    const { chargebackCloseFiguresOf, chargebackClosedOrderNote } = require("../../packages/utils/chargeback-close-copy");

    const note = chargebackClosedOrderNote(
      chargebackCloseFiguresOf({
        total: 300,
        refundedMinor: 30000,
        refundSettledMinor: 10000,
        chargebackLostMinor: 5000,
      }),
    );

    expect(note).not.toContain("is not owed");
    expect(note).toContain("promised 200.00 EGP");
    expect(note).toContain("returned 50.00 EGP");
    expect(note).toContain("150.00 EGP is not being sent");
  });

  it("is refused by the cancel door, because a closed row has nothing left to send", async () => {
    // The fixture reaches `outstandingRefundMinor` rather than stopping at the settled short-circuit:
    // 100 has come back, so `refundSettledRefusesCancel` answers true and the door goes on to the
    // remainder question, which is the reader this case is named for. (With a null settled figure it
    // returned at the first gate and the case passed without ever asking the reader - the money lane
    // removed the short-circuit by mutation and it stayed green.)
    const { refundOnRecordRefusesCancel, outstandingRefundMinor } = require("../../packages/utils/cancel-refusal");
    const row = {
      totalMinor: 30000,
      refundedMinor: 30000,
      refundSettledMinor: 10000,
      chargebackLostMinor: 10000,
      chargebackLossClosedAt: new Date("2026-12-02T00:00:00Z"),
    };
    // The reader first, so a green here cannot be the short-circuit's: nothing is outstanding on a
    // row a person closed on its loss.
    expect(outstandingRefundMinor(row)).toBe(0);
    // And the door's answer follows its own rule - nothing left to send is not a cancellation - so a
    // closed-on-loss row is refused rather than offered a refund of zero.
    expect(refundOnRecordRefusesCancel(row)).toBe(true);
  });
});

describe("the close on a recorded chargeback loss (row 1298)", () => {
  // A close that can run twice is a close whose idempotency lives nowhere. The second press rewrote
  // the same fields and answered 200, which looked harmless and proved the route had no notion of
  // "already done" - and the row came back to the queue with its button either way.
  const closedRow = () =>
    queuedRow({
      refundStatus: "pending",
      refundAttempts: 4,
      refundOwedMinor: 30000,
      chargebackLostAt: new Date("2026-12-01T00:00:00Z"),
      chargebackLostMinor: 30000,
      chargebackLossClosedAt: new Date("2026-12-02T00:00:00Z"),
    });

  it("refuses a second close on a stamped row, and writes nothing", async () => {
    db.orders.findUnique.mockResolvedValue({ ...closedRow() });

    const res = makeRes();
    await settleManualOrderRefund(
      {
        params: { orderId: ORDER_ID },
        user: { id: "admin-1" },
        body: { chargebackLossMinor: 30000 },
      } as any,
      res,
      jest.fn(),
    );

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json.mock.calls[0][0].message).toContain("already closed on the chargeback loss");
    expect(db.orders.updateMany).not.toHaveBeenCalled();
  });

  it("stamps the row on the first close, so a second press has something to read", async () => {
    const { state, apply } = rowStore(
      queuedRow({
        refundStatus: "pending",
        refundAttempts: 4,
        refundOwedMinor: 30000,
        chargebackLostAt: new Date("2026-12-01T00:00:00Z"),
        chargebackLostMinor: 30000,
      }),
    );
    db.orders.findUnique.mockResolvedValue({ ...state.row });
    db.orders.updateMany.mockImplementation(async ({ where, data }: any) => {
      if (!matches(where, state.row)) return { count: 0 };
      apply(data);
      state.writes.push({ where, data });
      return { count: 1 };
    });

    const res = makeRes();
    await settleManualOrderRefund(
      {
        params: { orderId: ORDER_ID },
        user: { id: "admin-1" },
        body: { chargebackLossMinor: 30000 },
      } as any,
      res,
      jest.fn(),
    );

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json.mock.calls[0][0].closedAsChargebackLoss).toBe(true);
    expect(state.row.chargebackLossClosedAt).toBeInstanceOf(Date);
    // The order keeps its own status on purpose; the stamp is what says the row is done.
    expect(state.row.refundStatus).toBe("pending");
    // The concurrency lives in the where, not in the check above it: two admins pressing at once
    // both pass the read, and only the first finds the row still unstamped. Without this clause the
    // second press overwrites the first's record and the suite stays green, which is how a
    // compare-and-set gets deleted as a tidy-up.
    const closeWrite = state.writes[state.writes.length - 1];
    // `unset`, not a bare null: a null filter matches nothing on Mongo for a row that has never
    // carried the column, which is every row this close is for - the integration flow caught that
    // on a fresh database. The claim is the two-arm OR the tree uses for every optional column.
    expect(closeWrite.where.AND).toContainEqual({
      OR: [{ chargebackLossClosedAt: null }, { chargebackLossClosedAt: { isSet: false } }],
    });
  });

  it("claims nothing on the arms that are not a close", async () => {
    // The other half of the clause: a payout does not touch the close stamp, so its filter must not
    // carry the claim - a where that always requires the field would refuse every ordinary settle.
    const { state, apply } = rowStore(queuedRow());
    db.orders.findUnique.mockResolvedValue({ ...state.row });
    db.orders.updateMany.mockImplementation(async ({ where, data }: any) => {
      if (!matches(where, state.row)) return { count: 0 };
      apply(data);
      state.writes.push({ where, data });
      return { count: 1 };
    });

    const res = await settle();

    expect(res.status).toHaveBeenCalledWith(200);
    const payoutWrite = state.writes[state.writes.length - 1];
    expect(JSON.stringify(payoutWrite.where)).not.toContain("chargebackLossClosedAt");
  });
});

// The payout transaction's catch answers two errors, and they are two facts. A duplicate key on the
// ledger's own idempotency key is the record that this payout exists. A write conflict is this
// transaction losing a race on the row to some other writer - the refund sweep raising the marker,
// the case sweep stamping an overdue payout, a drift landing on the payment - and none of those is a
// settlement. Both used to answer "This refund was settled a moment ago", so a person was told the
// money went out on a press that wrote nothing, and reloaded to find the row still in the queue.
describe("the two refusals the payout transaction can answer", () => {
  it("says the payout was already recorded when the ledger key refuses a second press", async () => {
    db.orders.findUnique.mockResolvedValue({ ...queuedRow() });
    db.ledger_entries.create.mockRejectedValueOnce(
      Object.assign(new Error("E11000 duplicate key error collection: ledger_entries"), { code: "P2002" }),
    );

    const res = await settle();

    expect(res.status).toHaveBeenCalledWith(409);
    // The key is the record: this is the one answer that may say the money went out.
    expect(res.json.mock.calls[0][0].message).toContain("settled a moment ago");
    // And the other direction: an arm that answered a duplicate with both sentences, or with the
    // conflict's, would pass a presence-only assertion.
    expect(res.json.mock.calls[0][0].message).not.toContain("changed while you were looking at it");
  });

  it("says neither sentence when the transaction ended without saying whether it committed", async () => {
    // P2028 is not a conflict. `write-conflict.ts` says so and this route relies on it: the client
    // cannot say whether the commit landed, so "nothing was written" is a lie that gets an admin to
    // pay a second time by hand. The route's answer is to throw - a 500 - and this case exists to
    // fail the day somebody widens the conflict arm to include it. Measured by the reviewer, who
    // added `|| error?.code === "P2028"` to the arm and watched the whole spec stay green.
    db.orders.findUnique.mockResolvedValue({ ...queuedRow() });
    db.ledger_entries.create.mockRejectedValueOnce(
      Object.assign(new Error("Transaction API error: Transaction already closed"), { code: "P2028" }),
    );

    const res = makeRes();
    const next = jest.fn();
    await settleManualOrderRefund(
      { params: { orderId: ORDER_ID }, user: { id: "admin-1" }, body: { reference: "vodafone-1" } } as any,
      res,
      next,
    );

    // The error goes to the error handler, untouched - not turned into a refusal.
    expect(next).toHaveBeenCalledTimes(1);
    expect(String(next.mock.calls[0][0]?.message)).toContain("Transaction already closed");
    // And neither refusal reached the screen: no 409, and no message at all - so neither sentence
    // can be the one an admin reads about a commit that may have landed.
    expect(res.status).not.toHaveBeenCalledWith(409);
    expect(res.json).not.toHaveBeenCalled();
  });

  it("decides the two arms with the shared predicates, not with a code spelled out here", async () => {
    // The reviewer replaced `isWriteConflict(error)` with `error?.code === "P2034"` and every case
    // stayed green, because only one spelling of a conflict is driven. The class is closed by
    // pinning the call site rather than by adding a second code: `write-conflict.ts` is the one
    // place that decides what a conflict is, and a local comparison is how it stops being.
    const source = readFileSync(
      join(__dirname, "../../apps/order-service/src/controllers/order/orders.ts"),
      "utf8",
    );
    const catchAt = source.indexOf("if (isDuplicateKey(error)) {");
    expect(catchAt).toBeGreaterThan(0);
    const region = source.slice(catchAt, catchAt + 4000);
    expect(region).toContain("isWriteConflict(error)");
    expect(region).not.toMatch(/code\s*===?\s*["']P20/);
  });

  it("says nothing was written when the transaction lost a write conflict", async () => {
    db.orders.findUnique.mockResolvedValue({ ...queuedRow() });
    db.ledger_entries.create.mockRejectedValueOnce(
      Object.assign(new Error("WriteConflict"), { code: "P2034" }),
    );

    const res = await settle();

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json.mock.calls[0][0].message).toContain("changed while you were looking at it");
    // The discriminating half: the sentence this route used to answer is gone from this arm. Both
    // assertions fail on the code before this cut, which is what makes them evidence about the fix.
    //
    // What is NOT asserted here is that no event reached the order's log. It is true - the ledger
    // insert precedes the two appends that would record this payout, so a throw from it stops them -
    // and it is true on the old code as well, which makes it a fact about the order of the writes
    // rather than about this change. An assertion that passes before and after proves nothing about
    // either, and a reader would take it as evidence that the log is protected by this arm.
    expect(res.json.mock.calls[0][0].message).not.toContain("settled a moment ago");
  });
});
