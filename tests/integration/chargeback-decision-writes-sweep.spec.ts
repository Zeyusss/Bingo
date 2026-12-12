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
    _id: { $oid: id },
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

beforeAll(async () => {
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

describe("the marker, measured on the database the sweep runs against", () => {
  it("selects a decided row whose marker is an explicit null, and never one whose marker was never written", async () => {
    const shopId = await makeShop();
    const crashed = await makeOrder(shopId);
    const legacy = await makeOrder(shopId);
    const finished = await makeOrder(shopId);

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
    // A tolerance rather than an exact count: the sweep walks every dispute row in the
    // database, so another spec's row is completed here too. The rows this test created are
    // asserted directly below, which is what says which rows the sweep acted on.
    expect(result.completed).toBeGreaterThanOrEqual(1);
    expect(result.legacy).toBeGreaterThanOrEqual(1);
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
    await makeDisputeRow({ orderId, intentId: `pi_${orderId}`, marker: null });

    const result = await sweepDisputeOrderWrites({ now: new Date() });

    expect(result).toMatchObject({ completed: 1, queued: 0, alreadyMarked: 0 });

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
    await makeDisputeRow({ orderId, intentId: `pi_${orderId}`, marker: null });

    const result = await sweepDisputeOrderWrites({ now: new Date() });

    expect(result).toMatchObject({ completed: 1, queued: 0 });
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
    await makeDisputeRow({ orderId, intentId: `pi_${orderId}`, marker: null });

    // Tolerance, not an exact count: the sweep walks every dispute row in the database.
    expect((await sweepDisputeOrderWrites({ now: new Date() })).completed).toBeGreaterThanOrEqual(1);
    const second = await sweepDisputeOrderWrites({ now: new Date() });

    // Nothing to look at, and nothing written: the row's marker is a date, so the page does
    // not select it. That is the idempotency - not a second guard, but a filter that only
    // ever names rows nobody has finished.
    expect(second).toMatchObject({ looked: 0, completed: 0, alreadyMarked: 0, queued: 0 });
    expect((await orderById(orderId)).needsReconciliationAt).toBeInstanceOf(Date);
  }, 60000);

  it("leaves a decision inside the grace window alone, and repairs the one just past it", async () => {
    const shopId = await makeShop();
    // Both sides of the window, and both numbers come from GRACE_MS rather than from a
    // literal: the arithmetic is what this case is about, so a window that moved would move
    // the case with it instead of leaving it passing against a number nobody changed.
    const insideId = await makeOrder(shopId);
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
    // At least this one: every case in this file shares one database, and the rows other
    // cases leave behind are counted by the same query.
    expect(result.inGrace).toBeGreaterThanOrEqual(1);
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
    await makeDisputeRow({
      orderId,
      intentId: `pi_${orderId}`,
      decidedMinutesAgo: 12,
      marker: null,
    });

    const result = await sweepDisputeOrderWrites({ now: new Date() });

    expect(result.inGrace).toBeGreaterThanOrEqual(1);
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
    await makeDisputeRow({ orderId, intentId: `pi_${orderId}`, state: "won", marker: null });

    const result = await sweepDisputeOrderWrites({ now: new Date() });

    // A tolerance rather than an exact count: the sweep walks every dispute row in the
    // database, so another spec's row is completed here too. The rows this test created are
    // asserted directly below, which is what says which rows the sweep acted on.
    expect(result.completed).toBeGreaterThanOrEqual(1);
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
