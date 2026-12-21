/**
 * The sweep that applies a dispute decision a hard crash left unapplied, measured on a real
 * database.
 *
 * The design rests on one fact a mocked client cannot answer: on Mongo an optional field
 * that was never written is absent, and an explicit null is a value. A decided row carrying
 * an explicit null is a decision nobody applied; a decided row carrying no marker at all is
 * a row decided before the column existed, which cannot be told apart from a finished one.
 * The sweep selects the first and only counts the second, and both sets are selected by
 * Prisma filter shapes - `{ isSet: true, equals: null }` and `{ isSet: false }` - whose
 * meaning is the whole repair. So this file inserts both shapes and asks the real client.
 *
 * What it does not cover: the wallet sync has no earning row to write against here, so the
 * ledger side of the repair is only exercised by the unit cases; and the provider is not
 * involved at all, which is the point of the sweep (utils/chargeback-writes-sweep.ts says
 * what that costs).
 *
 * Needs a replica set:
 *   MONGO_TEST_URL='mongodb://localhost:27017/bingo_test?replicaSet=rs0&directConnection=true' npm run test:integration
 */
process.env.DATABASE_URL = process.env.MONGO_TEST_URL;

const { assertTestDatabase } = require("../support/test-database");
const { clearCollections } = require("../support/clear-collections");

const hexId = () =>
  Array.from({ length: 24 }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");

// The stamp the dispute handler writes, verbatim: the queue reads it by kind and reason, and
// a paraphrase here would let the sweep write a stamp the handler's own readers ignore.
const DISPUTE_REASON =
  "A chargeback was opened on this payment. This order is held, and nothing moves on it, until the bank's decision is recorded.";

// The window's value is the sweep's own constant, read in beforeAll with the module it
// belongs to, not a copy: this file is the only place the number is measured against a real
// database, and a duplicated literal would pin a value that nothing keeps in step with the
// sweep. A boundary case built from a copy passes while the two disagree.
let GRACE_MS: number;

let prisma: any;
let sweepDisputeOrderWrites: any;
let disputeDecisionPendingWhere: any;

const insert = async (collection: string, document: Record<string, unknown>) => {
  const result: any = await prisma.$runCommandRaw({ insert: collection, documents: [document] });
  if (result.n !== 1) throw new Error(`insert into ${collection} failed: ${JSON.stringify(result)}`);
};

const makeShop = async () => {
  const seller = hexId();
  const shop = hexId();
  const now = new Date();
  await insert("sellers", {
    _id: { $oid: seller },
    name: "Dispute Sweep Spec Seller",
    email: `dispute-sweep-${seller}@example.test`,
    phone_number: `+2001${seller.slice(0, 8)}`,
    country: "EG",
    password: "x",
    createdAt: { $date: now.toISOString() },
    updatedAt: { $date: now.toISOString() },
  });
  await insert("shops", {
    _id: { $oid: shop },
    name: `Dispute Sweep Spec Shop ${shop.slice(0, 6)}`,
    slug: `dispute-sweep-${shop}`,
    category: [],
    address: "Cairo",
    socialLinks: [],
    sellerId: { $oid: seller },
    createdAt: { $date: now.toISOString() },
    updatedAt: { $date: now.toISOString() },
  });
  return shop;
};

/** A paid order with no refund state of its own: the shape the lost arm turns "disputed". */
const makeOrder = async (shopId: string, over: Record<string, unknown> = {}) => {
  const id = hexId();
  const now = new Date();
  await insert("orders", {
    _id: { $oid: id }, stateVersion: 0,
    shopId: { $oid: shopId },
    userId: { $oid: hexId() },
    products: [],
    total: 500,
    status: "Paid",
    paymentMethod: "Card",
    paymentIntentId: `pi_${id}`,
    isDeleted: false,
    createdAt: { $date: now.toISOString() },
    updatedAt: { $date: now.toISOString() },
    ...over,
  });
  return id;
};

/**
 * One dispute row, written the way the claim writes it - or the way the schema's absence
 * writes it, when `marker` is the string "absent".
 */
const makeDisputeRow = async (input: {
  orderId: string;
  intentId: string;
  state?: string;
  decidedMinutesAgo?: number;
  marker: Date | null | "absent";
}) => {
  const decidedAt = new Date(Date.now() - (input.decidedMinutesAgo ?? 30) * 60 * 1000);
  const document: Record<string, unknown> = {
    _id: { $oid: hexId() },
    orderId: { $oid: input.orderId },
    disputeId: "dp_1",
    paymentIntentId: input.intentId,
    state: input.state ?? "lost",
    decidedAt: { $date: decidedAt.toISOString() },
    openedAt: { $date: new Date(decidedAt.getTime() - 3600_000).toISOString() },
    updatedAt: { $date: new Date().toISOString() },
  };
  if (input.marker !== "absent") {
    document.ordersWrittenAt = input.marker === null ? null : { $date: input.marker.toISOString() };
  }
  await insert("chargeback_disputes", document);
  return decidedAt;
};

const orderById = (id: string) => prisma.orders.findUnique({ where: { id } });
const rowFor = (orderId: string) =>
  prisma.chargeback_disputes.findFirst({ where: { orderId } });
// This row's membership of the set a run selects from, read on its own: the counters below are
// totals over every dispute row in the database, so the per-row reading is the one that names
// whose row was looked at.
const pendingRowsFor = (orderId: string) =>
  prisma.chargeback_disputes.findMany({
    where: { orderId, ...disputeDecisionPendingWhere() },
    select: { orderId: true },
  });

// Why every case below takes a run before it creates anything, and why every case starts from an
// empty database.
//
// The counters a run returns are totals over every dispute row in the database, not over this
// file's rows: a run completes another spec's decided row as readily as this one's. So the
// assertion is the difference this test's own rows made to a counter, measured against a run
// taken while they did not exist. That difference only belongs to this test if nothing else is
// in the database to complete, which is what the clear in `beforeEach` buys: a baseline run is
// itself a full sweep, so a foreign row that merely exists before it is completed by it, and the
// measured run then has nothing left to count - Expected 1, Received 0, for a row this file never
// wrote. The page cap makes the other direction worse: one page of 25 ordered by decidedAt, no
// loop, so 25 foreign rows ahead of this case's row make the difference negative rather than
// zero.
//
// An exact `completed: 1` held only while this file was alone in the database, and a `>= 1`
// tolerance was satisfied by a row this test never wrote. A difference measured from an empty
// start is the reading of a total that says whose row it counted.
//
// This is a serial-only file, and the clear is the reason it is: run beside another spec and it
// would delete that spec's fixtures mid-run. `--runInBand` in e2e.yml is what keeps that from
// happening, not a property of the assertions.
beforeAll(async () => {
  // The clear in `beforeEach` empties nine collections, so it asks first whether the database it
  // is pointed at is a test database. Every other live suite in the tree calls this before its
  // first clear, and this file now clears, so it is the same guard rather than a second rule.
  assertTestDatabase(
    process.env.MONGO_TEST_URL ?? process.env.DATABASE_URL,
    "tests/integration/chargeback-decision-writes-sweep.spec.ts",
  );
  prisma = require("@packages/libs/prisma").default;
  await prisma.$connect();
  ({
    sweepDisputeOrderWrites,
    DISPUTE_WRITES_SWEEP_GRACE_MS: GRACE_MS,
  } = require("../../apps/order-service/src/utils/chargeback-writes-sweep"));
  ({ disputeDecisionPendingWhere } = require("../../apps/order-service/src/utils/chargeback-order-writes"));
}, 60000);

afterAll(async () => {
  await prisma.$disconnect();
});

// The collections this file reads or writes, emptied before every case. The list is the closure of
// what the sweep can touch, not a reading of its two entry modules: every model access in the five
// modules it reaches - `chargeback-writes-sweep.ts`, `chargeback-order-writes.ts`,
// `seller-ledger-write.ts`, `seller-ledger-malformed.ts`, `wallet-lock.ts` - plus the collection
// names `order-events.ts` passes to `modelOf`, which is a dynamic lookup and the one a search for
// `prisma.<model>` does not find. That is chargeback_disputes, orders, shops, ledger_entries,
// ledger_refusals, chargeback_caps, wallet_locks and order_events from the sweep, and sellers from
// this file's own fixtures.
//
// `deleteMany` through the client rather than a raw command, so a model that leaves the schema
// fails here instead of clearing nothing. The rows keyed by this order's own id could not collide
// with this file's rows anyway; they are in the list so the clear is a statement about the file
// rather than about the shape of a key.
const CLEARED = [
  "chargeback_disputes",
  "orders",
  "shops",
  "sellers",
  "ledger_entries",
  "ledger_refusals",
  "chargeback_caps",
  "wallet_locks",
  "order_events",
] as const;

// Every model is attempted even when one throws, and the failure names the ones that were not
// emptied: a bare loop stops at the first error and leaves every collection after it dirty, which
// is how a case that measures a difference starts measuring rows from the case before it.
beforeEach(async () => {
  await clearCollections(prisma, CLEARED);
});

describe("a decided row another spec could have left behind", () => {
  // Seeded once, before any case in this file runs, and removed by the clear in `beforeEach`.
  // This is the shape another spec leaves: decided, past the grace window, marker pending, with
  // an order the sweep can complete. Without the clear the baseline run inside the first case
  // completes it, `before.completed` becomes 1, and the difference that case measures falls to
  // zero - which is the probe the money line ran by hand, here as a case.
  let foreignOrderId: string;

  beforeAll(async () => {
    const shopId = await makeShop();
    foreignOrderId = await makeOrder(shopId);
    await makeDisputeRow({
      orderId: foreignOrderId,
      intentId: `pi_${foreignOrderId}`,
      decidedMinutesAgo: 30,
      marker: null,
    });
  }, 60000);

  it("is gone before every case, so what a case measures is its own row", async () => {
    // The clear ran, so neither the foreign row nor its order is in the database any more.
    expect(await rowFor(foreignOrderId)).toBeNull();
    expect(await orderById(foreignOrderId)).toBeNull();

    // And the measurement this file rests on still reads one row for one row.
    const shopId = await makeShop();
    const orderId = await makeOrder(shopId);
    const before = await sweepDisputeOrderWrites({ now: new Date() });
    await makeDisputeRow({ orderId, intentId: `pi_${orderId}`, marker: null });
    const result = await sweepDisputeOrderWrites({ now: new Date() });
    expect(result.completed - before.completed).toBe(1);
    expect((await orderById(orderId)).needsReconciliationAt).toBeInstanceOf(Date);
  }, 60000);
});

describe("the marker, measured on the database the sweep runs against", () => {
  it("selects a decided row whose marker is an explicit null, and never one whose marker was never written", async () => {
    const shopId = await makeShop();
    const crashed = await makeOrder(shopId);
    const legacy = await makeOrder(shopId);
    const finished = await makeOrder(shopId);

    // The run this case measures against, taken while none of its three rows exist.
    const before = await sweepDisputeOrderWrites({ now: new Date() });

    await makeDisputeRow({ orderId: crashed, intentId: `pi_${crashed}`, marker: null });
    await makeDisputeRow({ orderId: legacy, intentId: `pi_${legacy}`, marker: "absent" });
    await makeDisputeRow({
      orderId: finished,
      intentId: `pi_${finished}`,
      marker: new Date(Date.now() - 5 * 60 * 1000),
    });

    const result = await sweepDisputeOrderWrites({ now: new Date() });

    // The crash is the only row acted on. The legacy row is counted, because nothing else
    // would ever mention it, and left alone: it cannot be told apart from a row whose
    // writes finished, and re-applying a decision to orders that already carry it is the
    // worse of the two errors.
    //
    // One row joined each set: the crash is the row this run completed, and the markerless row
    // is the row it counted as legacy. A run that left the crash pending, or a legacy count
    // that stopped seeing a row with no marker at all, moves one of these by zero.
    expect(result.completed - before.completed).toBe(1);
    expect(result.legacy - before.legacy).toBe(1);
    expect(await pendingRowsFor(crashed)).toHaveLength(0);
    expect((await orderById(crashed)).needsReconciliationAt).toBeInstanceOf(Date);
    expect((await orderById(legacy)).needsReconciliationAt ?? null).toBeNull();
    expect((await orderById(finished)).needsReconciliationAt ?? null).toBeNull();
  }, 60000);

  it("takes a marker the claim created as pending, because the create writes null rather than nothing", async () => {
    // The claim creates a row when the read found none, and it writes `ordersWrittenAt: null`
    // explicitly. A create that omitted the field would write an absence, and every crash on
    // that path would land in the legacy set the sweep never repairs.
    const shopId = await makeShop();
    const orderId = await makeOrder(shopId);

    await prisma.chargeback_disputes.create({
      data: {
        orderId,
        disputeId: "dp_1",
        paymentIntentId: `pi_${orderId}`,
        state: "lost",
        decidedAt: new Date(),
        ordersWrittenAt: null,
      },
    });

    const pending = await prisma.chargeback_disputes.findMany({
      where: { orderId, ...disputeDecisionPendingWhere() },
      select: { orderId: true },
    });
    expect(pending).toHaveLength(1);
  }, 60000);
});

describe("a decision the crash left unapplied", () => {
  it("applies the writes the handler would have applied, and marks the row written", async () => {
    const shopId = await makeShop();
    const orderId = await makeOrder(shopId);
    // The run this case measures against, taken while this test's row does not exist.
    const before = await sweepDisputeOrderWrites({ now: new Date() });
    await makeDisputeRow({ orderId, intentId: `pi_${orderId}`, marker: null });

    const result = await sweepDisputeOrderWrites({ now: new Date() });

    // This row is the one row the run added to the completed count, and it added nothing to
    // the two counts a repair that failed or raced would move.
    expect(result.completed - before.completed).toBe(1);
    expect(result.queued - before.queued).toBe(0);
    expect(result.alreadyMarked - before.alreadyMarked).toBe(0);
    expect(await pendingRowsFor(orderId)).toHaveLength(0);

    const order = await orderById(orderId);
    // The stamp, by the handler's own kind and reason, so the queue and the hand-payout
    // guard cannot tell the repair from the original write.
    expect(order.needsReconciliationAt).toBeInstanceOf(Date);
    expect(order.reconciliationKind).toBe("dispute");
    expect(order.reconciliationReason).toBe(DISPUTE_REASON);
    expect(order.chargebackDisputeId).toBe("dp_1");
    // The loss record is cleared with the stamp: the row says no loss is recorded on this
    // payment and this dispute is the one being stamped.
    expect(order.chargebackLostAt ?? null).toBeNull();
    expect(order.chargebackLostMinor ?? null).toBeNull();
    // And the refund state, on an order that had none worth keeping.
    expect(order.refundStatus).toBe("disputed");

    // The marker is a date now, and the row has left the pending set for good.
    const row = await rowFor(orderId);
    expect(row.ordersWrittenAt).toBeInstanceOf(Date);
  }, 60000);

  it("keeps a refund state the provider could not verify, as the handler does", async () => {
    const shopId = await makeShop();
    // "unverified" is what a committed refund carries when the payment provider could not
    // be read. The handler's refund-state write excludes it and its settled-or-owed set
    // names it, so the decision leaves the row alone and the settle sweep keeps the
    // question it is asking the provider. A repair that lost that word would answer the
    // question itself, by overwriting the row.
    const orderId = await makeOrder(shopId, { refundStatus: "unverified" });
    // The run this case measures against, taken while this test's row does not exist.
    const before = await sweepDisputeOrderWrites({ now: new Date() });
    await makeDisputeRow({ orderId, intentId: `pi_${orderId}`, marker: null });

    const result = await sweepDisputeOrderWrites({ now: new Date() });

    // One completed row, this one, and nothing left for the next run.
    expect(result.completed - before.completed).toBe(1);
    expect(result.queued - before.queued).toBe(0);
    const order = await orderById(orderId);
    expect(order.refundStatus).toBe("unverified");
    // The stamp still lands: the handler stamps a row whatever its refund state, and the
    // sweep applies what the handler would rather than a narrower rule of its own.
    expect(order.needsReconciliationAt).toBeInstanceOf(Date);
    // And the row is marked, because the decision was applied as far as it goes.
    expect((await rowFor(orderId)).ordersWrittenAt).toBeInstanceOf(Date);
  }, 60000);

  it("does nothing on a second run, because the row left the set the first one completed", async () => {
    const shopId = await makeShop();
    const orderId = await makeOrder(shopId);
    // The run this case measures against, taken while this test's row does not exist.
    const before = await sweepDisputeOrderWrites({ now: new Date() });
    await makeDisputeRow({ orderId, intentId: `pi_${orderId}`, marker: null });

    const first = await sweepDisputeOrderWrites({ now: new Date() });
    // The first run is the one that completed this row, which is what makes the second run's
    // silence a claim about a row that has already been repaired.
    expect(first.completed - before.completed).toBe(1);
    const markedAt = (await rowFor(orderId)).ordersWrittenAt;
    // The second run. Its totals are not asserted - they count every dispute row in the
    // database - so what it did is read on this row below.
    await sweepDisputeOrderWrites({ now: new Date() });

    // Nothing to look at, and nothing written. Read on this row rather than on the run's
    // totals, which count every dispute row in the database: this row is out of the pending
    // set, and the marker is still the value the first run wrote.
    expect(await pendingRowsFor(orderId)).toHaveLength(0);
    expect((await rowFor(orderId)).ordersWrittenAt).toEqual(markedAt);
    expect((await orderById(orderId)).needsReconciliationAt).toBeInstanceOf(Date);
  }, 60000);

  it("leaves a decision inside the grace window alone, and repairs the one just past it", async () => {
    const shopId = await makeShop();
    // Both sides of the window, and both numbers come from GRACE_MS rather than from a
    // literal: the arithmetic is what this case is about, so a window that moved would move
    // the case with it instead of leaving it passing against a number nobody changed.
    const insideId = await makeOrder(shopId);
    // The run this case measures against, taken while neither of its rows exists.
    const before = await sweepDisputeOrderWrites({ now: new Date() });
    await makeDisputeRow({
      orderId: insideId,
      intentId: `pi_${insideId}`,
      decidedMinutesAgo: GRACE_MS / 60000 - 1,
      marker: null,
    });
    const outsideId = await makeOrder(shopId);
    await makeDisputeRow({
      orderId: outsideId,
      intentId: `pi_${outsideId}`,
      decidedMinutesAgo: GRACE_MS / 60000 + 1,
      marker: null,
    });

    const result = await sweepDisputeOrderWrites({ now: new Date() });

    // The window keeps the sweep out of the way of the attempt that is still running: the
    // handler's own writes live in seconds, and its catch queues the failure in the same
    // attempt. Acting inside it would race a live handler.
    //
    // The two rows are the difference in both counters: the inside one joined the in-grace set
    // and nothing else, and the outside one is the row this run completed. A window read
    // backwards would move both numbers by zero.
    expect(result.inGrace - before.inGrace).toBe(1);
    expect(result.completed - before.completed).toBe(1);
    expect((await orderById(insideId)).needsReconciliationAt ?? null).toBeNull();
    expect((await rowFor(insideId)).ordersWrittenAt).toBeNull();
    // One minute the other side of the same number is repaired: the window is a boundary,
    // not a direction, and a sweep that read it backwards would leave every crash alone.
    expect((await orderById(outsideId)).needsReconciliationAt).toBeInstanceOf(Date);
    expect((await rowFor(outsideId)).ordersWrittenAt).toBeInstanceOf(Date);
  }, 60000);

  it("still protects a decision twelve minutes old, which is not derived from the window", async () => {
    // The boundary case above takes both of its ages from GRACE_MS, so it moves with the
    // constant and passes whatever the constant is - it pins the arithmetic, not the value.
    // This age is deliberately a number the spec states for itself: a handler that has been
    // running for twelve minutes is the case the window exists for, so a window shorter than
    // that is the change this case is here to refuse. Read against the constant, this is the
    // only place in the suite that reddens when the window is shortened.
    const shopId = await makeShop();
    const orderId = await makeOrder(shopId);
    // The run this case measures against, taken while this test's row does not exist.
    const before = await sweepDisputeOrderWrites({ now: new Date() });
    await makeDisputeRow({
      orderId,
      intentId: `pi_${orderId}`,
      decidedMinutesAgo: 12,
      marker: null,
    });

    const result = await sweepDisputeOrderWrites({ now: new Date() });

    // This row is the one row that joined the in-grace set, so a window that no longer
    // protects twelve minutes of work moves this by zero.
    expect(result.inGrace - before.inGrace).toBe(1);
    expect((await orderById(orderId)).needsReconciliationAt ?? null).toBeNull();
    expect((await rowFor(orderId)).ordersWrittenAt).toBeNull();
  }, 60000);

  it("applies a won decision as the clear it is, not as a loss", async () => {
    const shopId = await makeShop();
    const orderId = await makeOrder(shopId);
    // The order the crashed win was about to clear: stamped for this dispute, carrying the
    // loss a person recorded, and blocked from shipping.
    await prisma.orders.update({
      where: { id: orderId },
      data: {
        needsReconciliationAt: new Date(),
        reconciliationReason: DISPUTE_REASON,
        reconciliationKind: "dispute",
        chargebackDisputeId: "dp_1",
        chargebackLostAt: new Date(),
        chargebackLostMinor: 50000,
        refundStatus: "disputed",
      },
    });
    // The run this case measures against, taken while this test's row does not exist.
    const before = await sweepDisputeOrderWrites({ now: new Date() });
    await makeDisputeRow({ orderId, intentId: `pi_${orderId}`, state: "won", marker: null });

    const result = await sweepDisputeOrderWrites({ now: new Date() });

    // This row is the row the run completed. What the win wrote is asserted on the order
    // itself below, which is where the difference between a win and a loss is observable.
    expect(result.completed - before.completed).toBe(1);
    expect(await pendingRowsFor(orderId)).toHaveLength(0);
    const order = await orderById(orderId);
    // The row's own state is the decision: a win clears the stamp, the loss record and the
    // disputed refund state, and the wallet sync then credits the debit back.
    expect(order.needsReconciliationAt ?? null).toBeNull();
    expect(order.chargebackLostAt ?? null).toBeNull();
    expect(order.chargebackLostMinor ?? null).toBeNull();
    expect(order.chargebackDisputeId ?? null).toBeNull();
    expect(order.refundStatus ?? null).toBeNull();
    expect((await rowFor(orderId)).ordersWrittenAt).toBeInstanceOf(Date);
  }, 60000);

  it("never acts on a row whose decision was not a decision", async () => {
    // An open dispute has no decision to apply, and a marker on it would be a claim the
    // handler never made. The state filter is what keeps the sweep out of it.
    const shopId = await makeShop();
    const orderId = await makeOrder(shopId);
    await makeDisputeRow({ orderId, intentId: `pi_${orderId}`, state: "open", marker: null });

    // Not bound: `looked` and `completed` are totals over every decided row in the database,
    // and no assertion below reads them. A binding kept for nothing is the compiler's to
    // report, so the call stands alone.
    await sweepDisputeOrderWrites({ now: new Date() });

    // No assertion on `looked`: it counts the decided rows the sweep examined, which is every
    // such row in the database rather than this one. `toBe(0)` here held only while this spec
    // was alone in the database; a tolerance would be vacuous. The claim the test makes is that
    // the sweep did not act on this row, and that is asserted on the row itself.
    expect((await orderById(orderId)).needsReconciliationAt ?? null).toBeNull();
    expect((await rowFor(orderId)).ordersWrittenAt).toBeNull();
  }, 60000);
});
