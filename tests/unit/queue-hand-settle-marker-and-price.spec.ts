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
import {
  chargebackLossClosedNote,
  chargebackRemainderNote,
} from "../../apps/order-service/src/controllers/order/orders";
import { outstandingRefundMinor } from "../../packages/utils/cancel-refusal";
import { refundPayoutPrice } from "../../packages/utils/order-status";
import { formatEgp } from "@packages/utils/currency";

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

describe("the payout of the remainder on a part-covered lost chargeback", () => {
  // The bank took 200 of a 300 payment the row had promised to refund. The commitment still carries
  // the whole 300, so the buyer is owed the 100 that is left, and the release takes the bank's 200
  // off the commitment. Two cases, and the second is the one that makes paying the remainder safe:
  // the settlement and the release are one transaction, so a release that cannot run must take the
  // payout with it. A `return` inside that transaction would COMMIT the settlement and answer a 409
  // over a row that has been paid with the claim still held - a double payment, which is the exact
  // state the ordering exists to prevent.
  const partCoveredRow = () =>
    queuedRow({
      refundStatus: "manual",
      refundOwedMinor: 30000,
      refundedMinor: 30000,
      refundSettledMinor: null,
      chargebackLostAt: new Date("2026-12-01T00:00:00Z"),
      chargebackLostMinor: 20000,
    });

  const drive = (row: Record<string, any>) => {
    const { state, apply } = rowStore(row);
    // A read of the store as it stands, not a snapshot taken once: the release re-reads the row
    // inside the transaction (that is where its pin and its floor come from), so a fixed answer
    // would price it against the row as it was before the settlement above it moved the marker.
    db.orders.findUnique.mockImplementation(async () => ({ ...state.row }));
    db.orders.updateMany.mockImplementation(async ({ where, data }: any) => {
      if (!matches(where, state.row)) return { count: 0 };
      apply(data);
      state.writes.push({ where, data });
      return { count: 1 };
    });
    // The transaction, as a transaction: a throw restores the row and the log it touched. Without
    // this the store keeps whatever the failing attempt wrote, and a case asserting that nothing
    // was written would be asserting it about a store that cannot roll back - it would fail on the
    // correct code and pass on the shape this cut exists to prevent.
    db.$transaction = async (work: any) => {
      const before = { ...state.row };
      const writesBefore = state.writes.length;
      const eventsBefore = db.order_events.create.mock.calls.length;
      try {
        return await work(require("../helpers/interactive-transaction-fixture").transactionView(db));
      } catch (error) {
        for (const key of Object.keys(state.row)) delete state.row[key];
        Object.assign(state.row, before);
        state.writes.length = writesBefore;
        db.order_events.create.mock.calls.length = eventsBefore;
        throw error;
      }
    };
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

  it("sends the remainder and takes the bank's part off the commitment, as a movement", async () => {
    const state = drive(partCoveredRow());

    const res = await press({ reference: "vodafone-1", chargebackLossMinor: 20000 });

    expect(res.json.mock.calls[0][0]).toEqual({ settled: true, amountMinor: 10000 });
    // The commitment comes down by the bank's part, not to the figure it leaves: 300 less 200 is
    // the 100 the buyer is still owed, and the fold sums movements.
    expect(state.row.refundedMinor).toBe(10000);
    // The marker is not the release's to move: the bank's money is not this platform's refund.
    expect(state.row.refundSettledMinor).toBe(10000);
    const released = appended().filter((event: any) => event?.kind === "refund_released");
    expect(released).toHaveLength(1);
    expect(released[0].data).toMatchObject({ amountMinor: 20000 });
    expect(state.row.chargebackLostMinor).toBe(20000);
  });

  it("takes the settlement with it when the release cannot run, and answers 409 rather than 200", async () => {
    // The row moves between the route's read and the write: the route prices from a commitment of
    // 300 and the row now holds 250, so the release's pin matches nothing. This is the ok:false path
    // the helper actually has - a pin that misses - and it is the one where a `return` would commit.
    const state = drive(partCoveredRow());
    // The route's first read prices the row at a commitment of 300. Every read after it answers a
    // row that now holds 250 - another writer moved the figure in the window - so the release's pin
    // (300) matches nothing.
    let reads = 0;
    db.orders.findUnique.mockImplementation(async () => {
      reads += 1;
      if (reads === 1) return { ...state.row };
      state.row.refundedMinor = 25000;
      return { ...state.row };
    });

    const res = await press({ reference: "vodafone-1", chargebackLossMinor: 20000 });

    // One: the settlement is not on the row.
    expect(state.row.refundStatus).toBe("manual");
    expect(state.row.refundSettledMinor).toBeNull();
    expect(state.row.refundedMinor).toBe(30000);
    // Two: the answer is the route's refusal, not a settlement of 100.
    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json.mock.calls[0][0].settled).toBeUndefined();
    expect(res.json.mock.calls[0][0].message).toContain("nothing was written and nothing was paid");
    // Three: neither movement reached the order's log.
    const kinds = appended().map((event: any) => event?.kind);
    expect(kinds).not.toContain("refund_released");
    expect(kinds).not.toContain("refund_settled");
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

describe("the note and the reader on a part-covered lost chargeback", () => {
describe("the close note on a recorded chargeback loss", () => {
  it("is produced when the bank's part covers what the row owed", () => {
    const note = chargebackLossClosedNote(30000, 30000);
    expect(note).toContain("is not owed");
    expect(note).toContain("no refund will be sent");
  });

  it("is refused when the bank's part leaves a remainder, rather than softened", () => {
    // The same words here would close a row that still has 100 to send: the person would read that
    // nothing is owed while the remainder sat there.
    expect(chargebackLossClosedNote(20000, 30000)).toBeNull();
  });

  it("is produced when the bank took more than the row owed", () => {
    // Over-covering is still a whole-loss close: nothing is left to send either way.
    expect(chargebackLossClosedNote(35000, 30000)).toContain("is not owed");
  });
});

describe("the figures the payout panel prints", () => {
  const row = { total: 300, refundOwedMinor: 30000, refundedMinor: 30000, refundSettledMinor: null };

  it("names the commitment, the bank's part and the remainder the route will pay", () => {
    const loss = 20000;
    const remainder = Math.max(0, Number(refundPayoutPrice(row).owedMinor ?? 0) - loss);
    const note = chargebackRemainderNote(30000, loss, remainder);
    // Read off the pricing function rather than written as literals: a literal here stays green when
    // the price changes and the sentence does not, which is the drift the shared function prevents.
    expect(note).toContain(`promised a refund of ${formatEgp(30000 / 100)}`);
    expect(note).toContain(`returned ${formatEgp(loss / 100)}`);
    expect(note).toContain(`still owed ${formatEgp(remainder / 100)}`);
    expect(remainder).toBe(10000);
  });
});

describe("what the buyer is still owed on a lost chargeback", () => {
  it("subtracts the bank's part, because the buyer already holds it", () => {
    // Total 300, nothing settled through us, the bank returned 200: 100 is still owed, not 300.
    expect(
      outstandingRefundMinor({ totalMinor: 30000, refundSettledMinor: null, chargebackLostMinor: 20000 }),
    ).toBe(10000);
  });

  it("answers the same as before when no loss is recorded", () => {
    expect(
      outstandingRefundMinor({ totalMinor: 30000, refundSettledMinor: 10000, chargebackLostMinor: null }),
    ).toBe(20000);
  });

  it("clamps at zero when the bank took more than the order was worth", () => {
    expect(
      outstandingRefundMinor({ totalMinor: 30000, refundSettledMinor: null, chargebackLostMinor: 40000 }),
    ).toBe(0);
  });
});

});
