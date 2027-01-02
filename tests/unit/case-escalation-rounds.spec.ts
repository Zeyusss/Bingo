// The rounds of a case's clock, end to end through the writes that start them.
//
// A case can need a person more than once, and the stamp that says "already handed
// over" has to belong to one round of the clock rather than to the case. Three
// writes start a round - an admin asking or chasing the seller, a seller answering,
// and a reopen - and each clears the stamp. What is asserted here is the sequence,
// not the field: clock runs out, an admin is told, the seller answers, and an admin
// is told again.
//
// The case row is held in memory and filtered by the where each call is given. That
// matters: a fake that returned count 1 regardless would pass with the clearing
// removed, because the escalation would claim a stamp it should not have been able
// to claim. This fake evaluates the query it is handed, so removing the clear makes
// the second claim lose and the second notice never happen.
// No Redis in this spec: the answer announces itself through the unseen counter
// and the live bus, and the real client dials 127.0.0.1:6379. With nothing
// listening, every call waits out the client's 5000 ms command timeout, which is
// also jest's per-test timeout, so the spec passes only on a machine that happens
// to run a Redis. The client is replaced here so it never runs one.
import { transactionView } from "../helpers/interactive-transaction-fixture";

// The reopen now reaches Redis (it clears the decided marker), so this spec needs a store rather
// than the real client: without one it gets ECONNREFUSED, answers through the route's catch, and
// ioredis holds the process open.
jest.mock("@packages/libs/redis", () => require("../helpers/redis-module-double").redisModuleDouble());
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn() }),
}));
jest.mock("node-cron", () => ({ __esModule: true, default: { schedule: jest.fn(() => ({ stop: jest.fn() })) } }));
jest.mock("@packages/libs/cron-lock", () => ({ acquireCronLock: jest.fn(async () => true) }));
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
jest.mock("@packages/error-handler/send-api-error", () => ({
  sendApiError: jest.fn((res: any, code: number, message: string) => res.status(code).json({ message })),
}));
// The real module with only the functions this file decides about stubbed. An enumerated factory
// here is what let `clearDecidedMarker` go missing when the reopen started calling it: the import
// was undefined, the await threw inside the route, and the spec reported the throw as its own.
jest.mock("../../apps/order-service/src/utils/case-decision", () => {
  const actual = jest.requireActual("../../apps/order-service/src/utils/case-decision");
  return { ...actual, decideCase: jest.fn(), settleManualRefund: jest.fn(), setFundsFrozen: jest.fn(async () => {}) };
});

// The subset of Prisma's Mongo filters these calls use: equality, Date equality,
// AND, OR, in, lte, gte, not, null and isSet. Anything else is a bug in the fake, not a
// silently-true match, so an unknown operator throws.
const matchesValue = (actual: any, cond: any): boolean => {
  if (cond === null) return actual === null || actual === undefined;
  if (cond instanceof Date) {
    return actual instanceof Date && actual.getTime() === cond.getTime();
  }
  if (cond && typeof cond === "object") {
    if ("isSet" in cond) {
      const present = actual !== null && actual !== undefined;
      return cond.isSet ? present : !present;
    }
    if ("not" in cond) {
      // Mongo's `not: null` is "exists and is not null", not "is absent".
      if (cond.not === null) return actual !== null && actual !== undefined;
      return actual !== cond.not;
    }
    if ("in" in cond) return (cond.in as any[]).includes(actual);
    if ("lte" in cond) return actual instanceof Date && actual.getTime() <= cond.lte.getTime();
    if ("gte" in cond) return actual instanceof Date && actual.getTime() >= cond.gte.getTime();
    throw new Error(`the fake does not implement this filter: ${JSON.stringify(cond)}`);
  }
  return actual === cond;
};

const matches = (row: any, where: any): boolean => {
  if (!where) return true;
  return Object.entries(where).every(([key, cond]) => {
    if (key === "AND") {
      return (Array.isArray(cond) ? cond : [cond]).every((clause) => matches(row, clause));
    }
    if (key === "OR") return (cond as any[]).some((clause) => matches(row, clause));
    return matchesValue(row[key], cond);
  });
};

const store: { cases: any[] } = { cases: [] };
const notifications = { create: jest.fn(async () => ({ id: "note" })) };
const caseEvents = { create: jest.fn(async () => ({ id: "event" })) };

const orderCases = {
  // The answer route's waiting read asks the raw pipeline one bounded question - both id columns
  // in both types, this shop, awaiting_seller, no decision stamp, at most two candidates - so the
  // store answers that pipeline rather than a typed `where`: a fake that answered only the typed
  // form would leave the route reading "no case waiting" and this spec would go green about a
  // case that never moved. The arms stay apart, as the reader sends them, so a reader that asked
  // only for `{ $oid }` finds none of these rows.
  aggregateRaw: jest.fn(async ({ pipeline }: any) => {
    const [match, , limit, project] = pipeline ?? [];
    const m = match?.$match;
    // The reopen's payout read: every case on one order, whichever type its orderId holds, with no
    // limit and no projection (packages/utils/order-case-rows.ts). Answered as a whole-row read so
    // a case carrying a plain-string orderId is found, which is the defect that reader fixes.
    if (m && !limit && !project) {
      const inList = Array.isArray(m.orderId?.$in) ? m.orderId.$in : null;
      if (!inList) throw new Error(`order_cases.aggregateRaw: orderId is not the both-types match: ${JSON.stringify(pipeline)}`);
      const wants = inList.map((value: any) =>
        value && typeof value === "object" && "$oid" in value ? String(value.$oid) : String(value),
      );
      return store.cases
        .filter((row: any) => {
          const value = row.orderId;
          const plain = value && typeof value === "object" && "$oid" in value ? String(value.$oid) : String(value);
          return wants.includes(plain);
        })
        .map((row: any) => ({ ...row, _id: { $oid: row.id } }));
    }
    if (!m || typeof limit?.$limit !== "number" || JSON.stringify(project?.$project) !== JSON.stringify({ _id: 1 })) {
      throw new Error(`order_cases.aggregateRaw: not the waiting read: ${JSON.stringify(pipeline)}`);
    }
    const arms = (condition: any, field: string) => {
      const inList = condition?.$in;
      if (!Array.isArray(inList)) throw new Error(`order_cases.aggregateRaw: ${field} is not the both-types match`);
      return inList.map((value: any) =>
        value && typeof value === "object" && "$oid" in value
          ? { oid: String(value.$oid) }
          : { plain: String(value) },
      );
    };
    const orderArms = arms(m.orderId, "orderId");
    const shopArms = arms(m.shopId, "shopId");
    const hit = (row: any, list: { oid?: string; plain?: string }[], field: string) => {
      const value = row[field];
      const oid = value && typeof value === "object" && "$oid" in value ? String(value.$oid) : null;
      return list.some((arm) => (oid !== null ? arm.oid === oid : arm.plain === String(value)));
    };
    return store.cases
      .filter(
        (row) =>
          hit(row, orderArms, "orderId") &&
          hit(row, shopArms, "shopId") &&
          row.status === m.status &&
          (row.decidedAt === null || row.decidedAt === undefined),
      )
      .slice(0, limit.$limit)
      .map((row) => ({ _id: { $oid: row.id } }));
  }),
  findFirst: jest.fn(async ({ where }: any) => store.cases.find((row) => matches(row, where)) ?? null),
  findUnique: jest.fn(async ({ where }: any) => store.cases.find((row) => matches(row, where)) ?? null),
  findMany: jest.fn(async ({ where }: any) => store.cases.filter((row) => matches(row, where))),
  updateMany: jest.fn(async ({ where, data }: any) => {
    const hit = store.cases.filter((row) => matches(row, where));
    for (const row of hit) Object.assign(row, data);
    return { count: hit.length };
  }),
  update: jest.fn(async ({ where, data }: any) => {
    const row = store.cases.find((r) => matches(r, where));
    if (!row) throw new Error(`no case matched ${JSON.stringify(where)}`);
    Object.assign(row, data);
    return row;
  }),
};

const prisma: any = {
  order_cases: orderCases,
  case_events: caseEvents,
  // The reopen marks the buyer's request accepted in its own transaction, so the store the reopen
  // writes through has to carry the model. No request waits in these cases.
  case_reopen_requests: {
    findFirst: jest.fn(async () => null),
    findMany: jest.fn(async () => []),
    create: jest.fn(async (args: any) => args?.data ?? {}),
    updateMany: jest.fn(async () => ({ count: 1 })),
  },
  notifications,
  users: { findFirst: jest.fn(async () => ({ id: "admin-1" })) },
  help_requests: { findUnique: jest.fn(), updateMany: jest.fn(async () => ({ count: 1 })) },
  shops: { findUnique: jest.fn(async () => ({ id: "shop-1", sellerId: "seller-1" })) },
  orders: { findMany: jest.fn(async () => []), findUnique: jest.fn(async () => null), updateMany: jest.fn(async () => ({ count: 1 })) },
  conversationGroup: { findFirst: jest.fn(async () => ({ id: "conv-1" })), create: jest.fn(async () => ({ id: "conv-1" })) },
  participant: { createMany: jest.fn(), deleteMany: jest.fn() },
  message: { create: jest.fn(async () => ({ id: "msg-1" })) },
  ledger_entries: { findMany: jest.fn(async () => []), findFirst: jest.fn(async () => null), count: jest.fn(async () => 0) },
  withdrawal_requests: { findFirst: jest.fn(async () => null), findMany: jest.fn(async () => []) },
  $transaction: jest.fn(async (fn: any) => fn(transactionView(prisma))),
};

jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
  readShopLedger: jest.fn(async () => []),
  heldMinorForShop: jest.fn(async () => 0),
  reservedRefundHoldMinorForShop: jest.fn(async () => 0),
  syncSellerLedgerQuietly: jest.fn(async () => {}),
}));

jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: prisma }));

// Registered after the object exists and required last: a factory that reads a
// const before it is initialised throws, and the app modules pull this one in.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: prisma }));

const redis = require("@packages/libs/redis").default;
const { escalateCaseToAdmin } = require("../../apps/order-service/src/utils/case-escalation");
const {
  answerHelpRequest,
  requestSellerAnswer,
  reopenCase,
} = require("../../apps/order-service/src/controllers/order/cases");
const { runCaseSweep } = require("../../apps/order-service/src/jobs/case-sweep.job");

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};
const next = jest.fn();

// The answer also tells the buyer; these are the ones addressed to a person who has
// to decide something.
const adminNotices = () =>
  notifications.create.mock.calls
    .map(([arg]: any) => arg.data)
    .filter((data: any) => data.receiverId === "admin-1");

const due = new Date("2026-03-03T09:00:00Z");
const afterDue = new Date("2026-03-05T09:00:00Z");

// Real ObjectId strings: the answer route's waiting read hands its ids to a typed `where: { id }`.
const CASE_A = "65f1a2b3c4d5e6f7a8b9c0e1";
const CASE_B = "65f1a2b3c4d5e6f7a8b9c0e2";

const caseRow = (over: Record<string, any> = {}) => ({
  id: CASE_A,
  orderId: "65f1a2b3c4d5e6f7a8b9c0d1",
  helpRequestId: "req-1",
  userId: "buyer-1",
  shopId: "shop-1",
  status: "awaiting_seller",
  adminRequestDueAt: due,
  ...over,
});

beforeEach(() => {
  jest.clearAllMocks();
  store.cases = [];
  prisma.help_requests.findUnique.mockResolvedValue({
    id: "req-1",
    orderId: "65f1a2b3c4d5e6f7a8b9c0d1",
    userId: "buyer-1",
    shopId: "shop-1",
    type: "damaged",
    message: "The screen is cracked.",
    createdAt: new Date("2026-12-06T10:00:00.000Z"),
  });
});

it("tells an admin when the clock runs out, and tells one again when the seller answers after it", async () => {
  store.cases = [caseRow()];

  // 1. The clock runs out. The case is handed to a person and stamped.
  const first = await escalateCaseToAdmin({ db: prisma, orderCase: store.cases[0], now: afterDue, runId: "sweep 1" });
  expect(first).toEqual({ ok: true });
  expect(store.cases[0].escalatedAt).toBeInstanceOf(Date);
  expect(adminNotices()).toHaveLength(1);

  // 2. The seller answers anyway - the case was still awaiting_seller, because a
  // hand-off changes who owns the case, not its status.
  const res = makeRes();
  await answerHelpRequest({ seller: { id: "seller-1" }, params: { id: "req-1" }, body: { answer: "accept" } } as any, res, next);
  expect(next).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(200);
  expect(store.cases[0].status).toBe("open");

  // 3. The answer is a new round, so an admin is told about it. Without the answer
  // clearing the stamp, the direct hand-off below finds nothing (it looks for an
  // unstamped open case) and the sweep's second pass does not either: the answer
  // reaches nobody, and the case waits at open forever.
  expect(adminNotices()).toHaveLength(2);
  const second = adminNotices()[1];
  expect(second.title).toContain("seller answered");
  expect(second.receiverId).toBe("admin-1");
  expect(caseEvents.create.mock.calls.filter(([arg]: any) => arg.data.kind === "escalated")).toHaveLength(2);
  // And the new round is stamped, so a later run does not tell the same admin twice.
  expect(store.cases[0].escalatedAt).toBeInstanceOf(Date);
  const again = await escalateCaseToAdmin({ db: prisma, orderCase: store.cases[0], now: afterDue, runId: "sweep 2", kind: "seller_answered" });
  expect(again).toMatchObject({ ok: false, reason: "already_escalated" });
  expect(adminNotices()).toHaveLength(2);
});

it("puts a re-chased case back in front of a person when its new clock runs out", async () => {
  // It reached an admin once, and the admin chased the seller instead of deciding.
  store.cases = [caseRow({ escalatedAt: new Date("2026-03-02T09:00:00Z"), escalatedReason: "seller_clock_expired" })];

  // The stamp is this round's, so the old one cannot be handed over twice.
  const first = await escalateCaseToAdmin({ db: prisma, orderCase: store.cases[0], now: afterDue, runId: "sweep 1" });
  expect(first).toMatchObject({ ok: false, reason: "already_escalated" });
  expect(adminNotices()).toHaveLength(0);

  // The admin chases the seller again: a fresh 48 hours, and a new round.
  const res = makeRes();
  await requestSellerAnswer({ params: { id: CASE_A }, user: { id: "admin-1" }, body: { note: "any news?" } } as any, res, next);
  expect(next).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(200);
  expect(store.cases[0].escalatedAt).toBeNull();
  const newDue = store.cases[0].adminRequestDueAt;
  expect(newDue.getTime()).toBeGreaterThan(due.getTime());

  // The new clock runs out, and this time the case reaches a person. Without the
  // clear, the stamp from the round that ended keeps it off the page and out of
  // every claim, and it waits past its deadline with nobody told.
  const second = await escalateCaseToAdmin({
    db: prisma,
    orderCase: store.cases[0],
    now: new Date(newDue.getTime() + 1000),
    runId: "sweep 2",
  });
  expect(second).toEqual({ ok: true });
  expect(adminNotices()).toHaveLength(1);
  expect(store.cases[0].escalatedAt).toBeInstanceOf(Date);
});

it("reopens a case with the previous round's stamp and answer cleared", async () => {
  store.cases = [
    caseRow({
      status: "decided",
      decidedAt: new Date("2026-03-04T09:00:00Z"),
      escalatedAt: new Date("2026-03-03T09:00:00Z"),
      escalatedReason: "seller_answered",
      sellerAnsweredAt: new Date("2026-03-03T08:00:00Z"),
      // The hand-payout clock is the third per-round stamp, and a reopen is one of the writes
      // that starts a round.
      handPayoutOverdueAt: new Date("2026-03-04T10:00:00Z"),
      refundStatus: null,
    }),
  ];

  // Row 2337: while that stamp stands the reopen is refused, because a hand payout made off the
  // screen writes nothing and the next decision would pay the buyer again. The queue's own
  // answer to the stamp is the declaration, which clears it (declare-payout-not-recorded.spec.ts);
  // once it is cleared the reopen runs and clears the rest of the round's stamps.
  const refused = makeRes();
  await reopenCase({ params: { id: CASE_A }, user: { id: "admin-1" }, body: { note: "new facts" } } as any, refused, next);
  expect(refused.status).toHaveBeenCalledWith(409);
  expect(next).not.toHaveBeenCalled();
  // The sentence, not only the status: the refusal is thrown by the arm and has to be caught by
  // `reopenCase`'s catch list. Without its code there the throw leaves through `next` as a 500 and
  // this assertion is the only thing in the tree that notices - the union, the arm and the message
  // all still exist, so every other reader of this refusal passes. Measured by replacing the code
  // in that list with one nothing throws: this case fails here and nowhere else.
  expect(refused.json).toHaveBeenCalledWith(
    expect.objectContaining({
      message: expect.stringContaining("its payout is not fully recorded"),
    }),
  );
  store.cases[0].handPayoutOverdueAt = null;
  // The marker the refused reopen left alone, and the one this one ends: planted here so the
  // assertion below can tell a clear that ran from a store that never had anything in it.
  redis.__store.set(`case-decision:${CASE_A}`, "decided");

  const res = makeRes();
  await reopenCase({ params: { id: CASE_A }, user: { id: "admin-1" }, body: { note: "new facts" } } as any, res, next);

  expect(next).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(200);
  // The reopen no longer clears the marker: it stays for the round it ended, and the next decision
  // is admitted because that marker names a round the case has left.
  expect(redis.__store.get(`case-decision:${CASE_A}`)).toBe("decided");
  expect(store.cases[0]).toMatchObject({
    status: "open",
    decidedAt: null,
    // A reopened case is not the round its old answer belonged to: left in place,
    // the answered-case pass would tell the admin who just reopened it that a
    // seller had answered.
    escalatedAt: null,
    escalatedReason: null,
    sellerAnsweredAt: null,
    // Left set, the refund queue would print "decided over a day ago and no payout has been
    // recorded" about a case that is open again, and the sweep would never re-stamp it - its
    // page excludes a stamped row, so the next decision would lose its whole day of grace.
    handPayoutOverdueAt: null,
  });
});

it("reaches a case the old sweep gave up on, instead of leaving it on a page no query reads", async () => {
  // The action: a case that sat past its deadline, was stamped as given up by the
  // sweep that used to refund these, and has waited ever since. Run the sweep and
  // count the notices addressed to an admin.
  store.cases = [
    caseRow({
      fundsFrozenAt: new Date("2026-03-01T09:00:00Z"),
      sweepGaveUpAt: new Date("2026-03-02T09:00:00Z"),
      sweepGaveUpReason: "order_refund_blocked",
      sweepAttempts: 3,
      sweepAttemptedAt: new Date("2026-03-02T09:00:00Z"),
    }),
  ];

  const result = await runCaseSweep({ prisma, now: afterDue, runId: "sweep given-up" });

  // On the base commit this is 0 notices and an empty page: the stamp excluded it
  // from the only query that reads these cases, and nothing writes the stamp any
  // more, so the set of abandoned cases was frozen and invisible.
  expect(result.escalated).toEqual([CASE_A]);
  expect(adminNotices()).toHaveLength(1);
  expect(adminNotices()[0].message).toContain("reached the end of the seller's 48 hours");
});

it("does not describe a case as undecided when it was decided between the read and its turn", async () => {
  // The action: a sweep reads its page, and before this case's turn an admin
  // decides it. The notice it would write says "Nothing has been refunded and
  // nothing is decided" - about a case decided seconds earlier.
  store.cases = [caseRow()];
  const readByTheRun = { ...store.cases[0] };

  // The decision lands in between.
  Object.assign(store.cases[0], { status: "decided", decidedAt: afterDue });

  const result = await escalateCaseToAdmin({ db: prisma, orderCase: readByTheRun, now: afterDue, runId: "sweep stale" });

  // On the base commit the claim tests only the escalation stamp and the lease, so
  // it lands and the false sentence is sent.
  expect(result).toMatchObject({ ok: false, reason: "already_decided" });
  expect(adminNotices()).toHaveLength(0);
});

it("claims only the case it read, not every case the where would match", async () => {
  // Two cases, both eligible: the same status, the same clock, no stamp and no
  // lease. The run is handed the first. A claim that dropped the id filter would
  // match both, the count would be 2, the guard would refuse, and the case it was
  // actually given would never be handed over - which is a hole a store holding
  // one row cannot see.
  store.cases = [
    caseRow(),
    caseRow({ id: CASE_B, helpRequestId: "req-2" }),
  ];

  const result = await escalateCaseToAdmin({ db: prisma, orderCase: store.cases[0], now: afterDue, runId: "sweep two rows" });

  expect(result).toEqual({ ok: true });
  expect(adminNotices()).toHaveLength(1);
  expect(store.cases[0].escalatedAt).toBeInstanceOf(Date);
  // The other case is untouched: it was not this run's to claim.
  expect(store.cases[1].escalatedAt).toBeUndefined();
  expect(store.cases[1].escalationLeaseUntil).toBeUndefined();
});

it("leaves the new round unstamped when a re-chase lands between the claim and the stamp", async () => {
  // The window is the notice write, the case_events write and the admin lookup.
  // An admin who re-chases the seller inside it starts a new round and clears the
  // stamp; the lease is left where it is, because that write is about the round,
  // not about the claim. A stamp keyed only on the lease then lands on the row
  // that now holds the new clock, and the new round is marked as handed over with
  // no notice written for it - and the sweep's page, which filters on an unset
  // stamp, never looks at it again until another round-start clears it.
  store.cases = [caseRow()];
  const readByTheRun = { ...store.cases[0] };
  const newDue = new Date(due.getTime() + 48 * 60 * 60 * 1000);

  const realCreate = notifications.create.getMockImplementation()!;
  notifications.create.mockImplementationOnce(async (arg: any) => {
    // The admin's re-chase lands here: new clock, stamp cleared, lease untouched.
    Object.assign(store.cases[0], { adminRequestDueAt: newDue, escalatedAt: null });
    return realCreate(arg);
  });

  const result = await escalateCaseToAdmin({ db: prisma, orderCase: readByTheRun, now: afterDue, runId: "sweep race" });

  // The notice for the round it described still goes out.
  expect(result).toEqual({ ok: true });
  expect(adminNotices()).toHaveLength(1);
  // But the row is left unstamped for the round it now holds, so the next run
  // reads it again. On the base commit this is a stamp: escalatedAt set, the new
  // clock on the row, and no notice for the new round.
  expect(store.cases[0].adminRequestDueAt.getTime()).toBe(newDue.getTime());
  expect(store.cases[0].escalatedAt).toBeNull();
  // The claim's lease is still on the row and runs out on its own; what matters is
  // that the row is not stamped, so the page reads it again.
  expect(store.cases[0].escalationLeaseUntil).toBeInstanceOf(Date);
});
