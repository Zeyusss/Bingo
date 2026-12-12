/**
 * The provider-confirmed refund write, against a real server.
 *
 * provider-refund-write-settled-marker.spec.ts asserts the document this write hands
 * Prisma, and that is the strongest thing a document assertion can do. Three things it
 * cannot measure, all of which decide whether the column ends where the unit cases say:
 *
 *   - `{ increment: n }` is the driver's $inc, applied by the server. A mock that records
 *     the argument agrees with any arithmetic, including arithmetic that would land twice.
 *   - the absent-marker arm of `sameNumberAsRead` is `unset(field)`, which is an OR of a
 *     null match and an `isSet: false` match. Whether that matches a column nobody wrote,
 *     and refuses one that was written, is a claim about the driver and the server.
 *   - the compare-and-set only refuses if a second writer really moves the row between the
 *     read and the write. In a mock both sides agree with whatever the test believes.
 *
 * Skipped on a box without a replica set: it refuses in beforeAll with the message the
 * other live specs use rather than skipping itself, because scripts/jest-integration-floor.js
 * turns a skipped case into a failed run.
 *
 *   MONGO_TEST_URL='mongodb://localhost:27017/bingo_test?replicaSet=rs0&directConnection=true' npm run test:integration
 *
 * Its own database: it drops the collection it writes to, and dropping orders in the
 * database another spec runs against would be this file breaking that one.
 */
const { assertTestDatabase } = require("../support/test-database");
const crypto = require("crypto");

const url = process.env.MONGO_TEST_URL ?? "";
const hasReplicaSet = /replicaSet|mongodb\+srv/.test(url);

const isolatedUrl = (() => {
  if (!hasReplicaSet) return "";
  const parsed = new URL(url);
  parsed.pathname = "/bingo_test_provider_marker";
  return parsed.toString();
})();

const id = () => crypto.randomBytes(12).toString("hex");

// One id per row, minted once, so a row keeps its identity across the write and the read.
const ROWS = {
  lowerMarker: id(),
  absentMarker: id(),
  movedUnderIt: id(),
  absentElsewhere: id(),
  setElsewhere: id(),
  // The two shapes the raise has to tell apart: a document Prisma never wrote the lists on
  // (which is what an ordinary create leaves), and one carrying a refund the provider failed.
  absentLists: id(),
  tombstoned: id(),
  sweepAbsent: id(),
};
const shopId = id();
const userId = id();

let prisma: any;
let providerRefundWrite: any;
let sameNumberAsRead: any;
let raiseRefundedMinorToTotal: any;

beforeAll(async () => {
  assertTestDatabase(isolatedUrl, "tests/integration/provider-refund-marker-live.spec.ts");
  if (!hasReplicaSet) {
    throw new Error(
      "test:integration needs MONGO_TEST_URL pointing at a replica set, for example " +
        "'mongodb://localhost:27017/bingo_test?replicaSet=rs0&directConnection=true'.",
    );
  }
  process.env.DATABASE_URL = isolatedUrl;
  prisma = require("@packages/libs/prisma").default;
  ({ providerRefundWrite } = require("../../apps/order-service/src/utils/reconciliation-refund-write"));
  ({ sameNumberAsRead, raiseRefundedMinorToTotal } = require("../../apps/order-service/src/utils/order-refund-record"));
  try {
    await prisma.$runCommandRaw({ drop: "orders" });
  } catch {
    // It was not there, which is the state this spec wants.
  }
});

afterAll(async () => {
  if (prisma) await prisma.$disconnect();
});

const row = (rowId: string, fields: Record<string, any> = {}) => ({
  id: rowId,
  shopId,
  userId,
  products: [],
  total: 5000,
  status: "Paid",
  ...fields,
});

const read = async (rowId: string) =>
  prisma.orders.findUnique({
    where: { id: rowId },
    select: { refundedMinor: true, refundSettledMinor: true, refundStatus: true, refundOwedMinor: true },
  });

/**
 * The write the reconciliation clear performs, composed the way the route composes it: the
 * refund write's own claim when it records money, the caller's claim either way, and the
 * marker pinned to the value the request read.
 */
const close = async (rowId: string, write: any, markerAsRead: number | null) => {
  const where: any = {
    id: rowId,
    needsReconciliationAt: { not: null },
    ...(write.where ? { AND: [write.where] } : {}),
    ...sameNumberAsRead("refundSettledMinor", markerAsRead),
  };
  return prisma.orders.updateMany({ where, data: write.data });
};

describe("the provider-confirmed refund write, against a real server", () => {
  it("ends a lower marker at the figure the write records, without recording new money", async () => {
    await prisma.orders.create({
      data: row(ROWS.lowerMarker, {
        refundedMinor: 5000,
        refundSettledMinor: 2000,
        refundStatus: "refunded",
        refundOwedMinor: 3000,
        needsReconciliationAt: new Date(),
      }),
    });
    const before = await read(ROWS.lowerMarker);
    expect(before).toEqual({
      refundedMinor: 5000,
      refundSettledMinor: 2000,
      refundStatus: "refunded",
      refundOwedMinor: 3000,
    });

    // The committed figure is already at the total, so this write records no new money...
    const write = providerRefundWrite({
      recordedMinor: 5000,
      refundedMinor: 5000,
      currentSettledMinor: 2000,
      statusBefore: "refunded",
    });
    expect(write.recordsMoney).toBe(false);
    expect(write.where).toBeNull();

    // ...and the marker still ends where the money ended: the server applies the increment.
    const result = await close(ROWS.lowerMarker, write, 2000);
    expect(result.count).toBe(1);
    expect(await read(ROWS.lowerMarker)).toEqual({
      refundedMinor: 5000,
      refundSettledMinor: 5000,
      refundStatus: "refunded",
      refundOwedMinor: null,
    });
  });

  it("sets an absent marker from the amount that moved, and raises the committed figure", async () => {
    await prisma.orders.create({
      data: row(ROWS.absentMarker, {
        refundedMinor: 3000,
        refundStatus: "pending",
        needsReconciliationAt: new Date(),
      }),
    });
    const before = await read(ROWS.absentMarker);
    // The read reports a column nobody wrote as null, while the filter below still tells it
    // apart from a written zero - which is why the pin cannot be a bare null and why this is
    // measured on a server rather than reasoned about from the document.
    expect(before.refundSettledMinor).toBeNull();

    const write = providerRefundWrite({
      recordedMinor: 3000,
      refundedMinor: 5000,
      currentSettledMinor: null,
      statusBefore: "pending",
    });
    expect(write.data.refundedMinor).toBe(5000);

    // The absent arm of the pin has to match the row it was read from, or this lands nowhere.
    const result = await close(ROWS.absentMarker, write, null);
    expect(result.count).toBe(1);
    const after = await read(ROWS.absentMarker);
    expect(after.refundedMinor).toBe(5000);
    expect(after.refundSettledMinor).toBe(5000);
    expect(after.refundOwedMinor).toBeNull();
  });

  it("refuses when the marker moved between the read and the write, instead of overshooting", async () => {
    await prisma.orders.create({
      data: row(ROWS.movedUnderIt, {
        refundedMinor: 5000,
        refundSettledMinor: 2000,
        refundStatus: "refunded",
        needsReconciliationAt: new Date(),
      }),
    });
    // The request's read.
    const markerAsRead = (await read(ROWS.movedUnderIt)).refundSettledMinor;
    expect(markerAsRead).toBe(2000);

    const write = providerRefundWrite({
      recordedMinor: 5000,
      refundedMinor: 5000,
      currentSettledMinor: markerAsRead,
      statusBefore: "refunded",
    });

    // A charge.refunded lands in the window: it raises the marker alone. No status, no stamp
    // and no committed figure moves with it, which is why the other terms cannot catch this.
    const concurrent = await prisma.orders.updateMany({
      where: { id: ROWS.movedUnderIt },
      data: { refundSettledMinor: { increment: 3000 } },
    });
    expect(concurrent.count).toBe(1);
    expect((await read(ROWS.movedUnderIt)).refundSettledMinor).toBe(5000);

    // The pinned claim now matches nothing, so nothing is written and no increment lands on
    // a marker this request never saw. Unpinned it would have written 8000 on a 5000 order.
    const result = await close(ROWS.movedUnderIt, write, markerAsRead);
    expect(result.count).toBe(0);
    const after = await read(ROWS.movedUnderIt);
    expect(after.refundSettledMinor).toBe(5000);
    expect(after.refundedMinor).toBe(5000);
    expect(after.refundStatus).toBe("refunded");
  });

  it("keeps an absent marker and a set one on different rows", async () => {
    await prisma.orders.create({ data: row(ROWS.absentElsewhere, { refundedMinor: 1000 }) });
    await prisma.orders.create({
      data: row(ROWS.setElsewhere, { refundedMinor: 1000, refundSettledMinor: 0 }),
    });

    const absent = await prisma.orders.findMany({
      where: { id: { in: [ROWS.absentElsewhere, ROWS.setElsewhere] }, ...sameNumberAsRead("refundSettledMinor", null) },
      select: { id: true },
    });
    // Absent is not zero: the row that carries a written zero is a different shape, and a
    // claim pinned to "no marker" must not land on it.
    expect(absent.map((r: any) => r.id)).toEqual([ROWS.absentElsewhere]);
  });
});

/**
 * The raise, against documents Prisma cannot write.
 *
 * Prisma leaves an omitted `String[]` absent in the document and materialises [] only when a
 * row is read back, and its generated filter for "this list does not contain X" ANDs the $in
 * with a `$ne $$REMOVE` guard that excludes an absent field. So a where-side id claim refuses
 * most real rows - which is what it did, on every charge.refunded and every settle, until the
 * claim moved into code. No unit double can represent the shape: a double's row always has
 * the key. This is the case that can.
 */
describe("the raise, against a document whose id lists were never written", () => {
  it("raises the figure on a row with no refundSettledIds and no refundFailedIds", async () => {
    await prisma.orders.create({ data: row(ROWS.absentLists, { status: "Cancelled", refundStatus: "pending" }) });
    // Take the fields off entirely, which is the shape a plain create leaves and the one a
    // where-side claim refuses.
    await prisma.$runCommandRaw({
      update: "orders",
      updates: [{ q: { _id: { $oid: ROWS.absentLists } }, u: { $unset: { refundSettledIds: "", refundFailedIds: "" } } }],
    });
    const raw = await prisma.$runCommandRaw({
      find: "orders",
      filter: { _id: { $oid: ROWS.absentLists } },
      projection: { refundSettledIds: 1, refundFailedIds: 1 },
    });
    const document = (raw as any).cursor.firstBatch[0];
    expect(document.refundSettledIds).toBeUndefined();
    expect(document.refundFailedIds).toBeUndefined();

    const raised = await prisma.$transaction(async (tx: any) =>
      raiseRefundedMinorToTotal({
        tx,
        orderId: ROWS.absentLists,
        totalMinor: 5000,
        guard: { refundStatus: "pending" },
        refundIds: ["re_live_1"],
      }),
    );
    expect(raised).toEqual({ ok: true, refundedTotal: 5000 });

    const after = await prisma.orders.findUnique({
      where: { id: ROWS.absentLists },
      select: { refundedMinor: true, refundSettledMinor: true, refundSettledIds: true, refundStatus: true },
    });
    expect(after.refundedMinor).toBe(5000);
    expect(after.refundSettledMinor).toBe(5000);
    expect(after.refundSettledIds).toEqual(["re_live_1"]);
  });

  it("still refuses a refund the provider already reported failed", async () => {
    await prisma.orders.create({ data: row(ROWS.tombstoned, { status: "Cancelled", refundStatus: "pending" }) });
    await prisma.$runCommandRaw({
      update: "orders",
      updates: [{ q: { _id: { $oid: ROWS.tombstoned } }, u: { $set: { refundFailedIds: ["re_failed"] } } }],
    });

    const refused = await prisma.$transaction(async (tx: any) =>
      raiseRefundedMinorToTotal({
        tx,
        orderId: ROWS.tombstoned,
        totalMinor: 5000,
        guard: { refundStatus: "pending" },
        refundIds: ["re_failed"],
      }),
    );
    expect(refused).toEqual({ ok: false, reason: "conflict" });

    const after = await prisma.orders.findUnique({
      where: { id: ROWS.tombstoned },
      select: { refundedMinor: true, refundSettledMinor: true },
    });
    expect(after.refundedMinor).toBeNull();
    expect(after.refundSettledMinor).toBeNull();
  });
});

/**
 * The sweep, on the same document shape.
 *
 * settle-pending-refund's id claim used to be a where clause too, and a pending row with no
 * lists is exactly what this job exists to settle - so the clause refused the population rather
 * than the replay. The refusal is decided from the row the sweep loaded now, and this is the
 * only kind of case that can see the difference: a double's row always carries the key.
 */
describe("the sweep, against a document whose id lists were never written", () => {
  it("settles a pending row that has no refundSettledIds and no refundFailedIds", async () => {
    const { settlePendingRefund } = require("../../apps/order-service/src/utils/settle-pending-refund");
    await prisma.orders.create({
      data: row(ROWS.sweepAbsent, {
        // orders.total is EGP in this codebase, and the sweep records piasters: 50 is the
        // 5000 this case asserts below. The other rows here pass their total explicitly.
        total: 50,
        status: "Cancelled",
        refundStatus: "pending",
        paymentIntentId: "pi_sweep_live",
        paymentMethod: "card",
        refundAttempts: 1,
        refundLastAttemptAt: new Date(),
      }),
    });
    await prisma.$runCommandRaw({
      update: "orders",
      updates: [{ q: { _id: { $oid: ROWS.sweepAbsent } }, u: { $unset: { refundSettledIds: "", refundFailedIds: "" } } }],
    });

    const loaded = await prisma.orders.findUnique({ where: { id: ROWS.sweepAbsent } });
    expect((loaded as any).refundSettledIds ?? []).toEqual([]);
    expect((loaded as any).refundFailedIds ?? []).toEqual([]);

    const logger = { info: jest.fn(), warning: jest.fn(), error: jest.fn() };
    await settlePendingRefund(loaded, {
      prisma,
      refundAlreadyIssued: async () => "issued",
      refundStateAtProvider: async () => ({ state: "succeeded", refundIds: ["re_sweep_1"] }),
      processRefund: async () => ({ refunded: true, message: "ok" }),
      logger,
    });

    const after = await prisma.orders.findUnique({
      where: { id: ROWS.sweepAbsent },
      select: { refundStatus: true, refundSettledMinor: true, refundSettledIds: true },
    });
    expect(after.refundStatus).toBe("refunded");
    expect(after.refundSettledMinor).toBe(5000);
    expect(after.refundSettledIds).toEqual(["re_sweep_1"]);
  });
});
