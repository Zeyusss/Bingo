// A double charge used to be one admin notice and a 24h Redis key that nothing
// re-read: whether the buyer's money came back was knowable only by a person
// opening the Stripe dashboard. These specs pin the queue and the re-check, and
// the two things the sweep must never do - treat an unreadable answer from
// Stripe as settled, and treat a refund that is still in flight as money back.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { hset: jest.fn(), hgetall: jest.fn(), hdel: jest.fn(), get: jest.fn(), set: jest.fn(), del: jest.fn() },
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { users: { findFirst: jest.fn() }, notifications: { create: jest.fn() } },
}));
const adminRecipient = jest.fn();
jest.mock("@packages/libs/notify/admins", () => ({
  adminRecipient: (...args: any[]) => adminRecipient(...args),
}));

import {
  RECONCILIATION_QUEUE_KEY,
  escalateReconciliation,
  listReconciliation,
  moneyStateOfCharge,
  readMoneyState,
  recordReconciliation,
} from "../../apps/order-service/src/utils/reconciliation-queue";

const HOUR = 60 * 60 * 1000;
const now = new Date("2026-12-06T10:00:00Z");
const hoursAgo = (hours: number) => new Date(now.getTime() - hours * HOUR).toISOString();

const makeCache = () => ({
  hset: jest.fn(),
  hget: jest.fn().mockResolvedValue(null),
  hgetall: jest.fn().mockResolvedValue({}),
  hdel: jest.fn(),
});
// The pass writes two kinds of record: the rotation stamp for every record it asks, and the
// escalation stamp for the one it told an admin about. A case that means "nothing was escalated"
// has to say which of the two it means now that the walk it took is stamped as it goes.
const escalationStamps = (cache: any) =>
  cache.hset.mock.calls
    .map(([, , value]: any[]) => JSON.parse(value))
    .filter((row: any) => row.lastEscalatedAt);

const makeDb = () => ({
  notifications: { create: jest.fn().mockResolvedValue({}) },
  // The sweep reads the payment's orders to compare their settled markers against the
  // refunds the provider shows. Empty by default: a payment with no rows on it has
  // nothing to be ahead of.
  orders: { findMany: jest.fn().mockResolvedValue([]) },
});
const makeApi = (intent: any) => ({
  paymentIntents: { retrieve: jest.fn().mockResolvedValue(intent) },
  charges: { retrieve: jest.fn() },
  refunds: { list: jest.fn().mockResolvedValue({ data: [], has_more: false }) },
});
const makeLog = () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() });

// Money taken and nothing given back.
const heldCharge = {
  id: "ch_1",
  amount: 25000,
  amount_captured: 25000,
  amount_refunded: 0,
  refunded: false,
  refunds: { data: [], has_more: false },
};
// Every refund fixture should state its status so it is clear which status rule it exercises.
// Money taken and fully given back, by a refund Stripe has settled.
const refundedCharge = {
  id: "ch_1",
  amount: 25000,
  amount_captured: 25000,
  amount_refunded: 25000,
  refunded: true,
  refunds: { data: [{ id: "re_1", amount: 25000, status: "succeeded" }], has_more: false },
};
// The case that used to delete the record: the charge's totals say the whole
// amount came back, and the refund behind them has not settled.
const refundInFlightCharge = {
  id: "ch_1",
  amount: 25000,
  amount_captured: 25000,
  amount_refunded: 25000,
  refunded: true,
  refunds: { data: [{ id: "re_1", amount: 25000, status: "requires_action" }], has_more: false },
};

// Money taken, half of it given back by a refund the provider has settled, so the
// payment still holds the other half.
const partlyRefundedHeldCharge = {
  id: "ch_1",
  amount: 25000,
  amount_captured: 25000,
  amount_refunded: 5000,
  refunded: false,
  refunds: {
    data: [{ id: "re_1", amount: 5000, status: "succeeded", metadata: {} }],
    has_more: false,
  },
};

const intentWith = (charge: any, status = "succeeded") => ({ id: "pi_1", status, latest_charge: charge });

const record = (overrides: Record<string, any> = {}) => ({
  eventId: "evt_1",
  intentId: "pi_1",
  sessionId: "sess-1",
  kind: "second paid intent for a session whose order already holds pi_0",
  amountMinor: 25000,
  orderIds: ["order-1"],
  createdAt: hoursAgo(3),
  ...overrides,
});

const queueWith = (cache: any, ...records: any[]) => {
  const stored: Record<string, string> = {};
  for (const item of records) stored[item.eventId] = JSON.stringify(item);
  cache.hgetall.mockResolvedValue(stored);
};

const run = (cache: any, db: any, api: any) =>
  escalateReconciliation({ now, redis: cache, prisma: db, stripe: api, logger: makeLog() });

beforeEach(() => {
  jest.clearAllMocks();
  adminRecipient.mockResolvedValue({ id: "admin-1" });
});

describe("recordReconciliation", () => {
  it("queues the payment under its event id, with what a person needs to find it", async () => {
    const cache = makeCache();

    await recordReconciliation({
      eventId: "evt_1",
      intentId: "pi_1",
      sessionId: "sess-1",
      kind: "paid intent with no sessionId in its metadata",
      amountMinor: 25000,
      orderIds: ["order-1"],
      now,
      redis: cache,
    });

    expect(cache.hset).toHaveBeenCalledWith(RECONCILIATION_QUEUE_KEY, "evt_1", expect.any(String));
    expect(JSON.parse(cache.hset.mock.calls[0][2])).toEqual({
      eventId: "evt_1",
      intentId: "pi_1",
      sessionId: "sess-1",
      kind: "paid intent with no sessionId in its metadata",
      amountMinor: 25000,
      orderIds: ["order-1"],
      createdAt: now.toISOString(),
    });
  });

  // A redelivery of the same Stripe event must not restart the clock: resetting
  // createdAt would keep the payment from ever reaching an hour old, and
  // resetting lastEscalatedAt would let it escalate twice inside a day.
  it("keeps the existing clock when the same event is recorded again", async () => {
    const cache = makeCache();
    cache.hget.mockResolvedValue(
      JSON.stringify(record({ createdAt: hoursAgo(5), lastEscalatedAt: hoursAgo(2) })),
    );

    const saved = await recordReconciliation({
      eventId: "evt_1",
      intentId: "pi_1",
      sessionId: "sess-1",
      kind: "second paid intent for a session whose order already holds pi_0",
      amountMinor: 25000,
      now,
      redis: cache,
    });

    expect(saved.createdAt).toBe(hoursAgo(5));
    expect(saved.lastEscalatedAt).toBe(hoursAgo(2));
    expect(JSON.parse(cache.hset.mock.calls[0][2])).toMatchObject({
      createdAt: hoursAgo(5),
      lastEscalatedAt: hoursAgo(2),
    });
  });

  it("skips a field that will not parse instead of dropping the queue", async () => {
    const cache = makeCache();
    cache.hgetall.mockResolvedValue({ evt_1: JSON.stringify(record()), evt_bad: "{not json" });

    const records = await listReconciliation(cache);

    expect(records.map((r) => r.eventId)).toEqual(["evt_1"]);
  });
});

describe("escalateReconciliation", () => {
  it("drops a payment Stripe says is fully refunded", async () => {
    const cache = makeCache();
    queueWith(cache, record());
    const db = makeDb();

    const result = await run(cache, db, makeApi(intentWith(refundedCharge)));

    expect(result.settled).toEqual(["evt_1"]);
    expect(cache.hdel).toHaveBeenCalledWith(RECONCILIATION_QUEUE_KEY, "evt_1");
    expect(db.notifications.create).not.toHaveBeenCalled();
  });

  it("drops a payment that was never taken", async () => {
    const cache = makeCache();
    queueWith(cache, record());
    const db = makeDb();

    const result = await run(cache, db, makeApi({ id: "pi_1", status: "canceled" }));

    expect(result.settled).toEqual(["evt_1"]);
    expect(cache.hdel).toHaveBeenCalledWith(RECONCILIATION_QUEUE_KEY, "evt_1");
  });

  // The finding this PR was sent back for. Stripe counts a refund in
  // amount_refunded and sets charge.refunded when the refund is created, and a
  // refund can be pending or requires_action - the states processRefund.ts
  // refuses to call settled. Read off the totals this record was deleted; read
  // off the refund objects the money is still held.
  it("keeps a payment whose refund is still in flight, even though the charge says it is refunded", async () => {
    const cache = makeCache();
    queueWith(cache, record());
    const db = makeDb();

    const result = await run(cache, db, makeApi(intentWith(refundInFlightCharge)));

    expect(result.settled).toEqual([]);
    expect(cache.hdel).not.toHaveBeenCalled();
    expect(result.escalated).toEqual(["evt_1"]);
    expect(db.notifications.create).toHaveBeenCalledTimes(1);
  });

  // The residual the promotion gate cannot close: a refund that settled and was later
  // reversed at the provider leaves the order's marker claiming money moved that the
  // provider no longer shows, and the only refund event this service handles is
  // charge.refunded, so nothing reports the reversal. The sweep holds both figures.
  it("says so when the settled record claims more money than the provider shows refunded", async () => {
    const cache = makeCache();
    queueWith(cache, record());
    const db = makeDb();
    db.orders.findMany.mockResolvedValue([{ id: "order-1", refundSettledMinor: 20000 }]);

    const result = await run(cache, db, makeApi(intentWith(partlyRefundedHeldCharge)));

    expect(result.escalated).toEqual(["evt_1"]);
    const message = String(db.notifications.create.mock.calls[0][0].data.message);
    // Both figures, so a person can see the gap without opening Stripe first.
    expect(message).toContain("order-1=200.00");
    expect(message).toContain("200.00 EGP");
    expect(message).toContain("50.00 EGP");
    // Both shapes named, because the figures cannot tell them apart.
    expect(message).toMatch(/later reversed/);
    expect(message).toMatch(/hand payout/);
    // What the marker is compared against is what the provider says moved, not what the
    // charge says was refunded: 5000, not the record's 20000.
    expect(message).toMatch(/Stripe shows 50\.00 EGP refunded/);
  });

  it("still escalates when the payment's orders cannot be read", async () => {
    // The notice is worth more than the sentence it was going to carry: an unreadable
    // order table must not stop the escalation that tells a person money is held.
    const cache = makeCache();
    queueWith(cache, record());
    const db = makeDb();
    db.orders.findMany.mockRejectedValue(new Error("orders read timed out"));

    const result = await run(cache, db, makeApi(intentWith(partlyRefundedHeldCharge)));

    expect(result.escalated).toEqual(["evt_1"]);
    const message = String(db.notifications.create.mock.calls[0][0].data.message);
    expect(message).not.toMatch(/settled record on/);
    expect(message).toContain("still holds");
  });

  it("says nothing about the record when the settled markers agree with the provider", async () => {
    const cache = makeCache();
    queueWith(cache, record());
    const db = makeDb();
    // 5000 settled against 5000 moved: the boundary. A row that never carried a marker
    // rides along so the absent case is covered in the same run.
    db.orders.findMany.mockResolvedValue([
      { id: "order-1", refundSettledMinor: 5000 },
      { id: "order-2", refundSettledMinor: 0 },
    ]);

    const result = await run(cache, db, makeApi(intentWith(partlyRefundedHeldCharge)));

    // The payment is still held, so it still escalates - this case is about the sentence,
    // not about the notice.
    expect(result.escalated).toEqual(["evt_1"]);
    const message = String(db.notifications.create.mock.calls[0][0].data.message);
    expect(message).not.toMatch(/settled record on/);
    expect(message).not.toMatch(/hand payout/);
    expect(message).not.toMatch(/Stripe shows/);
    // The notice still names the money it holds, which is the whole reason it fires;
    // what it must not do is name the record.
    expect(message).toContain("200.00 EGP");
  });

  it("keeps a payment whose only refund failed", async () => {
    const cache = makeCache();
    queueWith(cache, record());
    const db = makeDb();
    const charge = {
      ...refundInFlightCharge,
      refunds: { data: [{ id: "re_1", amount: 25000, status: "failed" }], has_more: false },
    };

    const result = await run(cache, db, makeApi(intentWith(charge)));

    expect(result.settled).toEqual([]);
    expect(cache.hdel).not.toHaveBeenCalled();
  });

  // Stripe keeps a failed refund in the list for ever. Counting it as unsettled
  // left a charge whose later refund succeeded escalating daily and never
  // settling, which is a safe failure but a wrong one.
  it("settles when a failed refund is followed by a succeeded full refund", async () => {
    const cache = makeCache();
    queueWith(cache, record());
    const db = makeDb();
    const charge = {
      ...refundedCharge,
      refunds: {
        data: [
          { id: "re_1", amount: 25000, status: "failed" },
          { id: "re_2", amount: 25000, status: "succeeded" },
        ],
        has_more: false,
      },
    };

    const result = await run(cache, db, makeApi(intentWith(charge)));

    expect(result.settled).toEqual(["evt_1"]);
    expect(cache.hdel).toHaveBeenCalledWith(RECONCILIATION_QUEUE_KEY, "evt_1");
  });

  it("does not settle when a failed refund sits beside a partial success", async () => {
    const cache = makeCache();
    queueWith(cache, record());
    const db = makeDb();
    const charge = {
      ...heldCharge,
      refunds: {
        data: [
          { id: "re_1", amount: 10000, status: "succeeded" },
          { id: "re_2", amount: 15000, status: "failed" },
        ],
        has_more: false,
      },
    };

    const result = await run(cache, db, makeApi(intentWith(charge)));

    expect(result.settled).toEqual([]);
    expect(result.escalated).toEqual(["evt_1"]);
  });

  it("escalates money still held after an hour to an admin", async () => {
    const cache = makeCache();
    queueWith(cache, record());
    const db = makeDb();

    const result = await run(cache, db, makeApi(intentWith(heldCharge)));

    expect(result.escalated).toEqual(["evt_1"]);
    // One row, through the shared resolver: the admin list unions the rows of the
    // admins that exist, so a row per admin would show the notice several times.
    expect(adminRecipient).toHaveBeenCalled();
    expect(db.notifications.create).toHaveBeenCalledTimes(1);
    const notice = db.notifications.create.mock.calls[0][0].data;
    expect(notice.receiverId).toBe("admin-1");
    expect(notice.message).toContain("pi_1");
    expect(notice.message).toContain("250.00 EGP");
    expect(notice.message).toContain("repeats daily");
    const stamped = escalationStamps(cache)[0];
    expect(stamped.lastEscalatedAt).toBe(now.toISOString());
    expect(cache.hdel).not.toHaveBeenCalled();
  });

  it("names the refusal in the notice, so a person reads why and not only which arm", async () => {
    // `kind` says which arm queued the payment and is stable on purpose; the refusal is the
    // other half, and without it the notice names an arm whose three outcomes need three
    // different answers from the person reading it.
    const cache = makeCache();
    queueWith(cache, record({ kind: "case-refund-reprice-refused", reason: "case_gone" }));
    const db = makeDb();

    await run(cache, db, makeApi(intentWith(heldCharge)));

    const notice = db.notifications.create.mock.calls[0][0].data;
    expect(notice.message).toContain("case-refund-reprice-refused (case_gone)");
  });

  it("says the kind alone when the queue entry carries no refusal token", async () => {
    const cache = makeCache();
    queueWith(cache, record({ kind: "case-refund-reprice-missed" }));
    const db = makeDb();

    await run(cache, db, makeApi(intentWith(heldCharge)));

    const notice = db.notifications.create.mock.calls[0][0].data;
    expect(notice.message).toContain("Why it is queued: case-refund-reprice-missed.");
    expect(notice.message).not.toContain("case-refund-reprice-missed (");
  });

  // A provider that never answers costs a record the intent read, the charge read and up to five
  // refund pages, each with a five-second timeout. The pass used to walk the whole hash anyway, so
  // it outlived the five-minute lock and the next hourly run started on top of it - two passes over
  // the same records, then three, during exactly the outage that fills the queue.
  it("stops taking records at its deadline, and says how many it left", async () => {
    const cache = makeCache();
    const five = ["a", "b", "c", "d", "e"].map((suffix) =>
      record({ eventId: `evt_${suffix}`, intentId: `pi_${suffix}`, createdAt: hoursAgo(0.1) }),
    );
    queueWith(cache, ...five);
    const db = makeDb();
    const api = {
      paymentIntents: { retrieve: jest.fn().mockRejectedValue(new Error("provider did not answer")) },
      charges: { retrieve: jest.fn() },
      refunds: { list: jest.fn() },
    };
    // The clock the deadline is measured against: the deadline is computed from its first answer,
    // and the pass asks it once per record. Two records fit, the third is past the deadline.
    let ticks = 0;
    const clock = jest.fn((): number => {
      ticks += 1;
      return ticks <= 3 ? 0 : 10_000;
    });

    const result = await escalateReconciliation({
      now,
      redis: cache,
      prisma: db,
      stripe: api,
      logger: makeLog(),
      deadlineMs: 1_000,
      clock,
    });

    // It stopped before taking the third: two reads at the provider, not five.
    expect(api.paymentIntents.retrieve).toHaveBeenCalledTimes(2);
    expect(result.checked).toBe(2);
    // The three it never reached are still queued, and the run's own numbers say so rather than
    // leaving a short pass looking like a quiet queue.
    expect(result.waiting).toBe(5);
  });

  it("starts the next pass at the record after the last one it asked", async () => {
    // The deadline is only safe because the walk rotates: a fixed order under a deadline starves
    // everything past the cut for ever.
    const stored = new Map<string, string>();
    const cache: any = {
      hset: jest.fn(async (_key: string, field: string, value: string) => {
        stored.set(field, value);
      }),
      hget: jest.fn(async (_key: string, field: string) => stored.get(field) ?? null),
      hgetall: jest.fn(async () => Object.fromEntries(stored)),
      hdel: jest.fn(async (_key: string, field: string) => {
        stored.delete(field);
      }),
    };
    const five = ["a", "b", "c", "d", "e"].map((suffix, index) =>
      record({
        eventId: `evt_${suffix}`,
        intentId: `pi_${suffix}`,
        // Distinct clocks so the order the first pass takes is not a tie: a, b, c, d, e.
        createdAt: new Date(now.getTime() - (5 - index) * 60 * 60 * 1000).toISOString(),
      }),
    );
    for (const item of five) stored.set(item.eventId, JSON.stringify(item));
    const api = {
      paymentIntents: { retrieve: jest.fn().mockRejectedValue(new Error("provider did not answer")) },
      charges: { retrieve: jest.fn() },
      refunds: { list: jest.fn() },
    };

    // First pass: two records fit, the rest are deferred.
    let firstTicks = 0;
    const firstClock = jest.fn((): number => {
      firstTicks += 1;
      return firstTicks <= 3 ? 0 : 10_000;
    });
    await escalateReconciliation({
      now,
      redis: cache,
      prisma: makeDb(),
      stripe: api,
      logger: makeLog(),
      deadlineMs: 1_000,
      clock: firstClock,
    });
    const askedFirst = api.paymentIntents.retrieve.mock.calls.map(([id]: any[]) => id);
    expect(askedFirst).toEqual(["pi_a", "pi_b"]);
    // And the two it asked are stamped, which is what the rotation orders on.
    expect(JSON.parse(stored.get("evt_a")!).lastAskedAt).toBe(now.toISOString());
    expect(JSON.parse(stored.get("evt_b")!).lastAskedAt).toBe(now.toISOString());

    // Second pass, with time to spare: it starts at the record the first one stopped before.
    api.paymentIntents.retrieve.mockClear();
    const second = await escalateReconciliation({
      now: new Date(now.getTime() + 60 * 60 * 1000),
      redis: cache,
      prisma: makeDb(),
      stripe: api,
      logger: makeLog(),
      deadlineMs: 60_000,
      clock: (): number => 0,
    });
    expect(api.paymentIntents.retrieve.mock.calls[0][0]).toBe("pi_c");
    expect(second.checked).toBe(5);
  });

  it("waits an hour before the first escalation", async () => {
    const cache = makeCache();
    queueWith(cache, record({ createdAt: hoursAgo(0.1) }));
    const db = makeDb();

    const result = await run(cache, db, makeApi(intentWith(heldCharge)));

    expect(result.waiting).toBe(1);
    expect(result.escalated).toEqual([]);
    expect(db.notifications.create).not.toHaveBeenCalled();
    expect(escalationStamps(cache)).toEqual([]);
  });

  it("escalates again a day later while the money is still held", async () => {
    const cache = makeCache();
    queueWith(cache, record({ createdAt: hoursAgo(30), lastEscalatedAt: hoursAgo(25) }));
    const db = makeDb();

    const result = await run(cache, db, makeApi(intentWith(heldCharge)));

    expect(result.escalated).toEqual(["evt_1"]);
    expect(db.notifications.create).toHaveBeenCalledTimes(1);
  });

  it("does not escalate twice inside the day", async () => {
    const cache = makeCache();
    queueWith(cache, record({ createdAt: hoursAgo(30), lastEscalatedAt: hoursAgo(2) }));
    const db = makeDb();

    const result = await run(cache, db, makeApi(intentWith(heldCharge)));

    expect(result.waiting).toBe(1);
    expect(db.notifications.create).not.toHaveBeenCalled();
  });

  // A record with no intent id can never be settled by this sweep: there is
  // nothing to ask Stripe about. Left as "unknown" it would sit in the queue for
  // ever looking like a failed read, which is silence.
  it("escalates a record that carries no payment intent instead of leaving it unknown", async () => {
    const cache = makeCache();
    queueWith(cache, record({ intentId: null }));
    const db = makeDb();
    const api = makeApi(intentWith(heldCharge));

    const result = await run(cache, db, api);

    expect(api.paymentIntents.retrieve).not.toHaveBeenCalled();
    expect(result.escalated).toEqual(["evt_1"]);
    expect(db.notifications.create).toHaveBeenCalledTimes(1);
    expect(db.notifications.create.mock.calls[0][0].data.message).toContain("no payment intent");
  });

  // Stripe can answer with the charge id instead of the object. Read as
  // unreadable, that payment would never settle and never escalate.
  it("reads the charge by id when Stripe answers with one", async () => {
    const cache = makeCache();
    queueWith(cache, record());
    const db = makeDb();
    const api = makeApi({ id: "pi_1", status: "succeeded", latest_charge: "ch_1" });
    api.charges.retrieve.mockResolvedValue(refundedCharge);

    const result = await run(cache, db, api);

    expect(api.charges.retrieve).toHaveBeenCalledWith("ch_1", { expand: ["refunds"] }, expect.any(Object));
    expect(result.settled).toEqual(["evt_1"]);
  });

  it("reads every page of a refund list", async () => {
    const cache = makeCache();
    queueWith(cache, record());
    const db = makeDb();
    const charge = {
      ...heldCharge,
      refunds: { data: [{ id: "re_1", amount: 15000, status: "succeeded" }], has_more: true },
    };
    const api = makeApi(intentWith(charge));
    api.refunds.list.mockResolvedValue({ data: [{ id: "re_2", amount: 10000, status: "succeeded" }], has_more: false });

    const result = await run(cache, db, api);

    expect(api.refunds.list).toHaveBeenCalledWith(
      expect.objectContaining({ charge: "ch_1", starting_after: "re_1" }),
      expect.any(Object),
    );
    expect(result.settled).toEqual(["evt_1"]);
  });

  // The failure this sweep must never have: a network error is not a resolution.
  // It is not silence either - a payment nobody can read is a person's problem on
  // the same clock as one that holds money.
  it("never settles a payment Stripe could not be read", async () => {
    const cache = makeCache();
    queueWith(cache, record({ createdAt: hoursAgo(0.2) }));
    const db = makeDb();
    const api = { paymentIntents: { retrieve: jest.fn().mockRejectedValue(new Error("socket hang up")) } };

    const result = await run(cache, db, api);

    expect(result.unreadable).toBe(1);
    expect(cache.hdel).not.toHaveBeenCalled();
    expect(escalationStamps(cache)).toEqual([]);
    // Still inside the hour, so it waits rather than escalating.
    expect(db.notifications.create).not.toHaveBeenCalled();
  });

  it("escalates a payment it could not read once the hour has passed", async () => {
    const cache = makeCache();
    queueWith(cache, record({ createdAt: hoursAgo(4) }));
    const db = makeDb();
    const api = { paymentIntents: { retrieve: jest.fn().mockRejectedValue(new Error("socket hang up")) } };

    const result = await run(cache, db, api);

    expect(result.escalated).toEqual(["evt_1"]);
    expect(db.notifications.create).toHaveBeenCalledTimes(1);
    const notice = db.notifications.create.mock.calls[0][0].data;
    expect(notice.message).toContain("could not be checked");
    expect(notice.message).toContain("socket hang up");
    expect(cache.hdel).not.toHaveBeenCalled();
  });

  it("quotes what is still held, not the original charge, on a partial refund", async () => {
    const cache = makeCache();
    queueWith(cache, record());
    const db = makeDb();
    const charge = {
      ...heldCharge,
      refunds: { data: [{ id: "re_1", amount: 15000, status: "succeeded" }], has_more: false },
    };

    await run(cache, db, makeApi(intentWith(charge)));

    const notice = db.notifications.create.mock.calls[0][0].data;
    expect(notice.message).toContain("still holds 100.00 EGP of the 250.00 EGP taken");
  });

  // The record's amount is the intent's amount_received, which is the amount the
  // customer authorised, not what the charge captured: on a partial capture it
  // overstates. The clause has to quote the charge's own figure.
  it("quotes the captured amount, not the intent's amount, when the charge captured less", async () => {
    const cache = makeCache();
    queueWith(cache, record());
    const db = makeDb();
    const charge = {
      ...heldCharge,
      amount: 25000,
      amount_captured: 20000,
      refunds: { data: [{ id: "re_1", amount: 5000, status: "succeeded" }], has_more: false },
    };

    await run(cache, db, makeApi(intentWith(charge)));

    const notice = db.notifications.create.mock.calls[0][0].data;
    expect(notice.message).toContain("still holds 150.00 EGP of the 200.00 EGP taken");
    expect(notice.message).not.toContain("250.00");
  });

  // A duplicate charge is queued because an order is attached to the *other*
  // intent, so the copy must not say nothing is attached to this payment.
  it("names why a duplicate charge is queued instead of claiming nothing is attached", async () => {
    const cache = makeCache();
    queueWith(cache, record({ kind: "second paid intent for a session whose order already holds pi_0" }));
    const db = makeDb();

    await run(cache, db, makeApi(intentWith(heldCharge)));

    const notice = db.notifications.create.mock.calls[0][0].data;
    expect(notice.message).toContain("Why it is queued: second paid intent for a session whose order already holds pi_0");
    expect(notice.message).not.toContain("nothing is attached");
  });

  it("keeps a payment queued when the escalation itself fails", async () => {
    const cache = makeCache();
    queueWith(cache, record());
    const db = makeDb();
    db.notifications.create.mockRejectedValue(new Error("mongo is down"));

    const result = await run(cache, db, makeApi(intentWith(heldCharge)));

    expect(result.escalated).toEqual([]);
    expect(escalationStamps(cache)).toEqual([]);
    expect(cache.hdel).not.toHaveBeenCalled();
  });

  it("keeps a payment queued when there is no admin to tell", async () => {
    const cache = makeCache();
    queueWith(cache, record());
    const db = makeDb();
    adminRecipient.mockResolvedValue(null);

    const result = await run(cache, db, makeApi(intentWith(heldCharge)));

    expect(result.escalated).toEqual([]);
    expect(escalationStamps(cache)).toEqual([]);
    expect(db.notifications.create).not.toHaveBeenCalled();
  });
});

describe("moneyStateOfCharge", () => {
  it("reads a charge whose only refund has settled", () => {
    expect(moneyStateOfCharge(refundedCharge, refundedCharge.refunds.data)).toBe("refunded");
  });

  it("reads a charge that still holds money", () => {
    expect(moneyStateOfCharge(heldCharge, [])).toBe("held");
  });

  it("reads a refund still in flight as money held, whatever the totals say", () => {
    expect(moneyStateOfCharge(refundInFlightCharge, refundInFlightCharge.refunds.data)).toBe("held");
  });

  it("counts only succeeded refunds and ignores failed ones", () => {
    expect(
      moneyStateOfCharge(refundedCharge, [
        { id: "re_1", amount: 25000, status: "failed" },
        { id: "re_2", amount: 25000, status: "succeeded" },
      ]),
    ).toBe("refunded");
  });

  it("does not count a partial refund as money back", () => {
    expect(moneyStateOfCharge(heldCharge, [{ id: "re_1", amount: 10000, status: "succeeded" }])).toBe("held");
  });

  it("reads a charge that captured nothing as money never taken", () => {
    expect(moneyStateOfCharge({ ...heldCharge, captured: false, amount_captured: 0 }, [])).toBe("not_taken");
  });
});

describe("readMoneyState", () => {
  it("reads a canceled intent with no charge as money never taken", async () => {
    expect(await readMoneyState(makeApi(null), { id: "pi_1", status: "canceled" })).toEqual({
      state: "not_taken",
      remainingMinor: null,
      capturedMinor: null,
    });
  });

  it("reports what is still held on a partly refunded charge", async () => {
    const charge = {
      ...heldCharge,
      refunds: { data: [{ id: "re_1", amount: 10000, status: "succeeded" }], has_more: false },
    };
    expect(await readMoneyState(makeApi(intentWith(charge)), intentWith(charge))).toEqual({
      state: "held",
      remainingMinor: 15000,
      capturedMinor: 25000,
    });
  });

  it("does not claim a payment is settled when the charge was not expanded and cannot be read", async () => {
    const api = makeApi(null);
    api.charges.retrieve.mockRejectedValue(new Error("charge not found"));
    await expect(readMoneyState(api, { id: "pi_1", status: "succeeded", latest_charge: "ch_1" })).rejects.toThrow();
  });
});

// Row 1905. A reinstatement that cleared the orders but could not re-open the refund obligation
// leaves a buyer whose money has nothing left to send it back. The standing instruction sends a
// person to refund at the provider, which leaves the obligation closed and erases the record of
// what the buyer is owed - and the re-open itself is reachable only from the webhook that queued
// this, so no screen can do it. The notice has to say both, not just the honest half.
describe("the reopen-missed notice", () => {
  it("says the obligation is still closed, that no screen re-opens it, and never sends the person to refund", async () => {
    const cache = makeCache();
    queueWith(cache, record({ kind: "refund-obligation-reopen-missed" }));
    const db = makeDb();

    await run(cache, db, makeApi(intentWith(heldCharge)));

    const notice = db.notifications.create.mock.calls[0][0].data;
    expect(notice.message).toContain("still closed");
    expect(notice.message).toContain("nothing will send the buyer their money back");
    expect(notice.message).toContain("No screen re-opens it yet");
    expect(notice.message).toContain("erases the record of what the buyer is owed");
    // The instruction that would leave the obligation closed and the payment record wrong.
    expect(notice.message).not.toContain("refund it");
    expect(notice.message).not.toContain("Check the payment in Stripe");
  });
});

// The one reason in this queue where the held money may be a completed sale. The standing
// instruction every other arm carries - refund it - is wrong here in both directions, so this
// reason names which figure is larger and says what that means instead.
describe("the capture-mismatch notice", () => {
  const mismatch = (amountMinor: number) =>
    record({ reason: "captured_amount_mismatch", amountMinor, orderIds: ["order-1", "order-2"] });

  it("names the excess that has no order behind it, and never says to refund it", async () => {
    const cache = makeCache();
    queueWith(cache, mismatch(27500));
    const db = makeDb();
    db.orders.findMany.mockResolvedValue([{ total: 100 }, { total: 50 }]);

    await run(cache, db, makeApi(intentWith({ ...heldCharge, amount: 27500, amount_captured: 27500 })));

    const notice = db.notifications.create.mock.calls[0][0].data;
    expect(notice.message).toContain("captured 275.00 EGP");
    expect(notice.message).toContain("150.00 EGP the orders on this session total");
    expect(notice.message).toContain("the excess has no order behind it");
    expect(notice.message).toContain("may be a sale that completed");
    // The instruction that would pay back a completed sale, or the shop's own money.
    expect(notice.message).not.toContain("refund it");
  });

  it("names the orders that exceed the capture, on the same reason", async () => {
    const cache = makeCache();
    queueWith(cache, mismatch(15000));
    const db = makeDb();
    db.orders.findMany.mockResolvedValue([{ total: 200 }, { total: 75 }]);

    await run(cache, db, makeApi(intentWith({ ...heldCharge, amount: 15000, amount_captured: 15000 })));

    const notice = db.notifications.create.mock.calls[0][0].data;
    expect(notice.message).toContain("orders on this session total 275.00 EGP");
    expect(notice.message).toContain("more than the 150.00 EGP the provider captured");
    expect(notice.message).toContain("paid less than its orders record");
    expect(notice.message).not.toContain("refund it");
  });

  it("keeps the standing instruction on every other reason", async () => {
    const cache = makeCache();
    queueWith(cache, record({ kind: "case-refund-reprice-missed", reason: "case_refund_reprice_missed" }));
    const db = makeDb();

    await run(cache, db, makeApi(intentWith(heldCharge)));

    const notice = db.notifications.create.mock.calls[0][0].data;
    expect(notice.message).toContain("Check the payment in Stripe and refund it, or record why it stands.");
  });
});
