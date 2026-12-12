/**
 * Row 693, the release half, against a real replica set.
 *
 * The unit cases for this run against a transaction double, and a double can only
 * answer the questions it was written to answer. Three things about this path are
 * the store's, not the double's: whether `unset("releasedMinor")` matches a row
 * whose field is absent rather than null, whether the count of holding cases sees
 * what the closing transaction just wrote, and what a second attempt is told when
 * the first has already taken the release. So this spec drives the real client.
 *
 * The money fixture is the unit cases' own: 100.00 total with a recorded 10.00 fee
 * leaves the seller 90.00, which is 9000 minor units.
 *
 * Two transactions actually in flight is the point of the concurrent cases. Two
 * sequential calls in one test prove nothing about the guard, because the first has
 * committed before the second reads.
 */
const url = process.env.MONGO_TEST_URL ?? "";

const crypto = require("crypto");

const NOW = new Date("2026-12-08T09:00:00Z");
const EARNING_MINOR = 90_00;
// The instant the mechanism went live, for these cases: thirty days before NOW, so
// every case this spec creates is in the sweep's scope and the bound is exercised
// rather than bypassed.
const SWEEP_START = new Date(NOW.getTime() - 30 * 24 * 60 * 60 * 1000);

let prisma: any;
let releaseOrderMoneyIfLastCaseClosed: any;
let releaseClosedCaseOrders: any;
let releaseOrderMoneyAfterCommit: any;
let decideCase: any;
let releaseSweepBacklog: any;
let savedSweepStart: string | undefined;

// A fresh ObjectId for every row this spec writes. The ids are only ever used to
// keep rows apart: nothing here joins to a shop or a user, and the order_cases
// unique key is the help request, so each case needs its own.
const oid = () => crypto.randomBytes(12).toString("hex");

beforeAll(async () => {
  if (!/replicaSet|mongodb\+srv/.test(url)) throw new Error("need a replica set in MONGO_TEST_URL");
  process.env.DATABASE_URL = url;
  prisma = require("@packages/libs/prisma").default;
  const caseRelease = require("../../apps/order-service/src/utils/case-release");
  releaseOrderMoneyIfLastCaseClosed = caseRelease.releaseOrderMoneyIfLastCaseClosed;
  releaseClosedCaseOrders = caseRelease.releaseClosedCaseOrders;
  releaseOrderMoneyAfterCommit = caseRelease.releaseOrderMoneyAfterCommit;
  releaseSweepBacklog = caseRelease.releaseSweepBacklog;
  decideCase = require("../../apps/order-service/src/utils/case-decision").decideCase;
  // The sweep reads its bound from the environment in production, so the cases that
  // drive it set the same variable rather than relying on a runner that happens to
  // have it - without this every sweep case here would take nothing and pass anyway.
  savedSweepStart = process.env.CASE_RELEASE_SWEEP_START;
  process.env.CASE_RELEASE_SWEEP_START = SWEEP_START.toISOString();
});

afterAll(async () => {
  if (savedSweepStart === undefined) delete process.env.CASE_RELEASE_SWEEP_START;
  else process.env.CASE_RELEASE_SWEEP_START = savedSweepStart;
  if (prisma) await prisma.$disconnect();
});

const makeOrder = async (over: Record<string, any> = {}) => {
  const shopId = oid();
  const userId = oid();
  const row = await prisma.orders.create({
    data: {
      shopId,
      userId,
      products: [],
      total: 100,
      status: "delivered",
      paymentMethod: "card",
      platformFeeMinor: 10_00,
      platformFeeRecordedAt: new Date("2026-12-01T00:00:00Z"),
      refundedMinor: 0,
      ...over,
    },
    select: { id: true },
  });
  return { id: row.id as string, shopId, userId };
};

const makeCase = async (order: { id: string; shopId: string; userId: string }, status = "open") => {
  const row = await prisma.order_cases.create({
    data: {
      orderId: order.id,
      helpRequestId: oid(),
      userId: order.userId,
      shopId: order.shopId,
      type: "not_received",
      status,
    },
    select: { id: true },
  });
  return row.id as string;
};

const closeCase = (tx: any, caseId: string) =>
  tx.order_cases.update({ where: { id: caseId }, data: { status: "decided", decidedAt: NOW } });

const release = (tx: any, orderId: string, caseId: string) =>
  releaseOrderMoneyIfLastCaseClosed({ tx, orderId, caseId, now: NOW });

const readOrder = (orderId: string) =>
  prisma.orders.findUnique({
    where: { id: orderId },
    select: { releasedMinor: true, releaseNumber: true },
  });

const releaseEvents = (caseIds: string[]) =>
  prisma.case_events.count({ where: { caseId: { in: caseIds }, kind: "release_recorded" } });

// A transaction that fails is an answer too, and the two honest ways to be told no
// here are the guard and Mongo's own conflict. Both are recorded rather than thrown,
// so a rejected promise cannot pass for a refusal.
const settled = (run: () => Promise<any>) =>
  run().then(
    (value: any) => value,
    (error: any) => ({ error: String(error?.message ?? error) }),
  );

it("releases the earning once, in the transaction that closed the last case", async () => {
  const order = await makeOrder();
  const decided = await makeCase(order, "decided");
  const last = await makeCase(order, "open");

  const outcome = await prisma.$transaction(async (tx: any) => {
    await closeCase(tx, last);
    return release(tx, order.id, last);
  });

  expect(outcome).toEqual({ released: true, amountMinor: EARNING_MINOR, reason: "released" });
  const after = await readOrder(order.id);
  expect(after.releasedMinor).toBe(EARNING_MINOR);
  expect(after.releaseNumber).toBe(1);
  expect(await releaseEvents([decided, last])).toBe(1);
});

it("does not release while another case still holds the order", async () => {
  const order = await makeOrder();
  const stillHolding = await makeCase(order, "awaiting_seller");
  const closing = await makeCase(order, "open");

  const outcome = await prisma.$transaction(async (tx: any) => {
    await closeCase(tx, closing);
    return release(tx, order.id, closing);
  });

  expect(outcome).toEqual({ released: false, amountMinor: 0, reason: "cases_open" });
  const after = await readOrder(order.id);
  expect(after.releasedMinor ?? null).toBeNull();
  expect(await releaseEvents([stillHolding, closing])).toBe(0);
});

it("answers a second release on the released order with no write and no error", async () => {
  const order = await makeOrder();
  const only = await makeCase(order, "open");
  const first = await prisma.$transaction(async (tx: any) => {
    await closeCase(tx, only);
    return release(tx, order.id, only);
  });
  expect(first.released).toBe(true);

  const second = await prisma.$transaction((tx: any) => release(tx, order.id, only));

  // The write count is zero, not an exception: `unset("releasedMinor")` matches
  // nothing on the second attempt, and the caller is told which refusal it was.
  expect(second).toEqual({ released: false, amountMinor: 0, reason: "already_released" });
  const after = await readOrder(order.id);
  expect(after.releasedMinor).toBe(EARNING_MINOR);
  expect(after.releaseNumber).toBe(1);
  expect(await releaseEvents([only])).toBe(1);
});

it("does not release again when a new case opens and closes on a released order", async () => {
  const order = await makeOrder();
  const first = await makeCase(order, "open");
  await prisma.$transaction(async (tx: any) => {
    await closeCase(tx, first);
    return release(tx, order.id, first);
  });

  const reopened = await makeCase(order, "open");
  const outcome = await prisma.$transaction(async (tx: any) => {
    await closeCase(tx, reopened);
    return release(tx, order.id, reopened);
  });

  // Once per order, not once per case cycle: a per-cycle release would pay the
  // same earning twice, and the seller's earning is one ledger row per order.
  expect(outcome).toEqual({ released: false, amountMinor: 0, reason: "already_released" });
  const after = await readOrder(order.id);
  expect(after.releasedMinor).toBe(EARNING_MINOR);
  expect(after.releaseNumber).toBe(1);
  expect(await releaseEvents([first, reopened])).toBe(1);
});

it("takes the release once when two transactions ask for it at the same moment", async () => {
  const order = await makeOrder();
  const only = await makeCase(order, "decided");

  const [a, b] = await Promise.all([
    settled(() => prisma.$transaction((tx: any) => release(tx, order.id, only))),
    settled(() => prisma.$transaction((tx: any) => release(tx, order.id, only))),
  ]);

  const winners = [a, b].filter((outcome: any) => outcome && outcome.released === true);
  expect(winners).toHaveLength(1);
  const loser: any = [a, b].find((outcome: any) => outcome !== winners[0]);
  // Either the guard refused it or Mongo refused the write; both are a no, and
  // neither may be a second release.
  const toldNo = loser.reason === "already_released" || typeof loser.error === "string";
  expect(toldNo).toBe(true);

  const after = await readOrder(order.id);
  expect(after.releasedMinor).toBe(EARNING_MINOR);
  expect(after.releaseNumber).toBe(1);
  expect(await releaseEvents([only])).toBe(1);
});

it("measures what two closes of two different cases on one order leave behind", async () => {
  const order = await makeOrder();
  const first = await makeCase(order, "open");
  const second = await makeCase(order, "open");

  // The production path, in the order the decision takes it: the attempt inside the
  // transaction that closed the case, then the same attempt again once that
  // transaction has committed. Driving only the first - which is what this case did
  // before - cannot produce a release here, because each transaction counts the
  // other's case as still open on its own snapshot.
  const closer = (caseId: string) =>
    settled(async () => {
      const inside = await prisma.$transaction(async (tx: any) => {
        await closeCase(tx, caseId);
        return release(tx, order.id, caseId);
      });
      if (inside && inside.released === true) return inside;
      return releaseOrderMoneyAfterCommit({ orderId: order.id, caseId, now: NOW });
    });
  const outcomes = await Promise.all([closer(first), closer(second)]);
  const releases = outcomes.filter((outcome: any) => outcome && outcome.released === true);
  const after = await readOrder(order.id);
  const events = await releaseEvents([first, second]);

  // The outcome, not the mechanism: two closes at once must produce exactly one
  // release. Zero is a lost release, which holds the seller's money with nothing on
  // any screen saying why; two is a double payment. The in-transaction attempt alone
  // cannot deliver this, because each transaction counts the other's case as still
  // open on its own snapshot, which is why the same decision path asks again after it
  // commits.
  expect(releases).toHaveLength(1);
  expect(after.releasedMinor).toBe(EARNING_MINOR);
  expect(after.releaseNumber).toBe(1);
  expect(events).toBe(1);
});

it("leaves the release to the later attempt when two transactions close at once", async () => {
  const order = await makeOrder();
  const first = await makeCase(order, "open");
  const second = await makeCase(order, "open");

  const closer = (caseId: string) =>
    settled(() =>
      prisma.$transaction(async (tx: any) => {
        await closeCase(tx, caseId);
        return release(tx, order.id, caseId);
      }),
    );
  const outcomes = await Promise.all([closer(first), closer(second)]);

  // The truth of this layer, pinned on its own: each transaction counts the other's
  // case as still open on its own snapshot, so neither releases. Mongo may refuse one
  // of the two writes instead; both are "no", and neither is a release.
  for (const outcome of outcomes) {
    expect(outcome.released).toBe(false);
    if (outcome.reason !== undefined) expect(outcome.reason).toBe("cases_open");
  }
  expect((await readOrder(order.id)).releasedMinor ?? null).toBeNull();
  expect(await releaseEvents([first, second])).toBe(0);
});

it("releases once when the two closes go through the decision itself", async () => {
  const order = await makeOrder();
  const first = await makeCase(order, "open");
  const second = await makeCase(order, "open");

  // The merge gate: the production path, not the two functions called in sequence.
  // decideCase takes the in-transaction attempt inside the transaction that closes the
  // case and asks again once it commits, which is where the second close becomes
  // visible. no_refund closes the case without moving money, so this measures the
  // release and nothing else.
  const decide = (caseId: string) =>
    settled(() => decideCase({ caseId, actorId: oid(), outcome: "no_refund", now: NOW }));
  const outcomes = await Promise.all([decide(first), decide(second)]);
  for (const outcome of outcomes) {
    expect(outcome.ok).toBe(true);
  }

  const after = await readOrder(order.id);
  expect(after.releasedMinor).toBe(EARNING_MINOR);
  expect(after.releaseNumber).toBe(1);
  expect(await releaseEvents([first, second])).toBe(1);
});

it("reaches a case decided long before any window, because its order has no release", async () => {
  const order = await makeOrder();
  const only = await makeCase(order, "decided");
  // Eight days ago: outside the seven-day window the first version of the sweep had, so
  // no code path could have reached this order.
  await prisma.order_cases.update({
    where: { id: only },
    data: { decidedAt: new Date(NOW.getTime() - 8 * 24 * 60 * 60 * 1000) },
  });

  await releaseClosedCaseOrders({ now: NOW, start: SWEEP_START, limit: 500 });

  const after = await readOrder(order.id);
  expect(after.releasedMinor).toBe(EARNING_MINOR);
  expect(after.releaseNumber).toBe(1);
  expect(await releaseEvents([only])).toBe(1);
});

it("keeps reaching older orders when the batch is smaller than the backlog", async () => {
  const orders: Array<{ id: string }> = [];
  for (let i = 0; i < 4; i += 1) {
    const order = await makeOrder();
    const decidedCase = await makeCase(order, "decided");
    // The bound reads decidedAt. A decided row without one is outside every window by
    // construction, so the first version of this case built four rows the sweep could
    // not see and passed only because there was no bound to miss them.
    await prisma.order_cases.update({
      where: { id: decidedCase },
      data: { decidedAt: new Date(NOW.getTime() - 60 * 60 * 1000) },
    });
    orders.push(order);
  }

  // A batch of two cannot hold four orders, so the first run must leave work behind and
  // the next runs must find it. The first version took the newest cases and let
  // released orders eat the batch, so the oldest were never reached at all.
  for (let run = 0; run < 4; run += 1) {
    await releaseClosedCaseOrders({ now: NOW, start: SWEEP_START, limit: 2 });
  }

  for (const order of orders) {
    const after = await readOrder(order.id);
    expect(after.releasedMinor).toBe(EARNING_MINOR);
    expect(after.releaseNumber).toBe(1);
  }
});

it("releases an order whose decision committed and whose release attempt never ran", async () => {
  const order = await makeOrder();
  const only = await makeCase(order, "open");

  // The crash window: the decision's transaction commits the close and clears the
  // mark, and the process dies before the post-commit attempt. Nothing on the request
  // path comes back for this order, so only the sweep can find it.
  await prisma.$transaction(async (tx: any) => {
    await closeCase(tx, only);
  });
  expect((await readOrder(order.id)).releasedMinor ?? null).toBeNull();

  const swept = await releaseClosedCaseOrders({
    db: prisma,
    now: NOW,
  });

  expect(swept.released.map((row: any) => row.orderId)).toContain(order.id);
  const after = await readOrder(order.id);
  expect(after.releasedMinor).toBe(EARNING_MINOR);
  expect(after.releaseNumber).toBe(1);
  expect(await releaseEvents([only])).toBe(1);

  // A second sweep writes nothing: the guard is the database's, not the job's.
  const again = await releaseClosedCaseOrders({
    db: prisma,
    now: NOW,
  });
  expect(again.released.map((row: any) => row.orderId)).not.toContain(order.id);
  expect(await releaseEvents([only])).toBe(1);
});

it("sizes the historical set against the real client, and reads the ledger's own entry types", async () => {
  const before = SWEEP_START;
  // The report's `total` counts every decided case in the database, so a straight read of it is
  // a number this case did not produce; the difference is this case's two. `total += 1` doubled
  // to `total += 2` leaves the old `>= 2` green and reds this line. Taken before the orders
  // exist, because the sweep is read-only.
  //
  // `total` counts the whole set while `limit` caps `rows` only, so the difference is sound but a
  // floor once the report is `truncated`, which this case does not assert: at 500 pages of 200 it
  // would take 100,000 decided cases before the two runs could read low.
  const beforeSweep = await releaseSweepBacklog({ db: prisma, before, limit: 50 });
  const paid = await makeOrder();
  const unpaid = await makeOrder();
  for (const order of [paid, unpaid]) {
    const decidedCase = await makeCase(order, "decided");
    await prisma.order_cases.update({
      where: { id: decidedCase },
      data: { decidedAt: new Date(SWEEP_START.getTime() - 24 * 60 * 60 * 1000) },
    });
  }
  // The wallet's own name for a card earning. The report asked for "earning" in an
  // earlier draft, which no writer in this tree emits, so every order would have read
  // "missing" - the one answer that invites paying someone twice.
  await prisma.ledger_entries.create({
    data: {
      orderId: paid.id,
      shopId: paid.shopId,
      account: "seller",
      entryType: "sale_earning",
      amountMinor: EARNING_MINOR,
      direction: "credit",
      idempotencyKey: `backlog-${oid()}`,
    },
  });

  const report = await releaseSweepBacklog({ db: prisma, before, limit: 50 });
  const byOrder = new Map(report.rows.map((row: any) => [row.orderId, row]));

  expect(report.total - beforeSweep.total).toBe(2);
  expect((byOrder.get(paid.id) as any).earning).toBe("recorded");
  expect((byOrder.get(paid.id) as any).earningEntryType).toBe("sale_earning");
  expect((byOrder.get(unpaid.id) as any).earning).toBe("missing");
  // Read-only: the report must not have released anything.
  const still = await readOrder(unpaid.id);
  expect(still.releasedMinor ?? null).toBeNull();
});
