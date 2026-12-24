/**
 * The provider-close claim, against a real server.
 *
 * provider-refund-yields-to-a-case-owned-row.spec.ts asserts the document the closes hand
 * Prisma, and that is the strongest thing a shape assertion can do. What it cannot prove is
 * what the server answers for it: `providerCloseNeedsNoRefundRecord()` is `unset("refundStatus")`,
 * and the absence arm exists only because Prisma does not match `{ refundStatus: null }` against
 * a column that was never written. That is a claim about the driver and the server, so it is
 * measured here on rows in both shapes, for the two closes that close a session the buyer never
 * received (row 3469).
 *
 * Both directions are measured. The claim as it stands now has to refuse a row that already
 * carries a record; the claim as it stood before - id and status and the marker pin, with no
 * record refusal - has to claim that same row, or the term is not what does the refusing.
 *
 * Skipped on a box without a replica set: it throws in beforeAll rather than skipping itself,
 * because scripts/jest-integration-floor.js turns a skipped case into a failed run.
 */
const { assertTestDatabase } = require("../support/test-database");
const crypto = require("crypto");

const url = process.env.MONGO_TEST_URL ?? "";
const hasReplicaSet = /replicaSet|mongodb\+srv/.test(url);

const isolatedUrl = (() => {
  if (!hasReplicaSet) return "";
  const parsed = new URL(url);
  parsed.pathname = "/bingo_test_provider_close_claim";
  return parsed.toString();
})();

const id = () => crypto.randomBytes(12).toString("hex");

const ROWS = {
  absent: id(),
  null: id(),
  manualPending: id(),
  refunded: id(),
  // The two other shapes a column carrying no figure holds. They are here because the clause that
  // refuses a row with a figure was once the negation of `gt: 0`, and that negation matched nothing
  // on a column that was never written: every clean order was refused. A mocked client cannot see
  // that - the where document is only a document until a server answers it.
  zeroFigures: id(),
  nullFigures: id(),
};
const shopId = id();
const userId = id();

let prisma: any;
let providerCloseNeedsNoRefundRecord: any;
// The real brand, not a lookalike: a structural copy here would cast cleanly to nothing and the
// fixture would stop standing in for the thing production passes.
import type { RefundWriterIdentity } from "../../apps/order-service/src/utils/order-refund-record";
let sameNumberAsRead: any;
let settledRefundRecord: any;

beforeAll(async () => {
  assertTestDatabase(isolatedUrl, "tests/integration/provider-close-claim-live.spec.ts");
  if (!hasReplicaSet) {
    throw new Error(
      "test:integration needs MONGO_TEST_URL pointing at a replica set, for example " +
        "'mongodb://localhost:27017/bingo_test?replicaSet=rs0&directConnection=true'.",
    );
  }
  process.env.DATABASE_URL = isolatedUrl;
  prisma = require("@packages/libs/prisma").default;
  ({ providerCloseNeedsNoRefundRecord } = require("../../apps/order-service/src/utils/provider-refund-owned-elsewhere"));
  ({ sameNumberAsRead, settledRefundRecord } = require("../../apps/order-service/src/utils/order-refund-record"));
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
  total: 250,
  status: "pending_payment",
  ...fields,
});

// The claim the seller-unavailable and completion-refused closes now write, built from the
// order row as the handler read it. Copied from the two sites rather than imported, because
// both are inline documents inside a webhook and there is nothing to import; the unit spec
// is what keeps the source and this in step.
// The identity is a branded type now (row 3813): a fixture cannot call `recordRefundObligation`, so
// the cast below is the one place a string becomes one. The unit spec's @ts-expect-error is the case
// that the brand cannot be bypassed anywhere else.
const claimNow = (order: any, writtenBy?: RefundWriterIdentity) => ({
  id: order.id,
  status: order.status,
  AND: [providerCloseNeedsNoRefundRecord(writtenBy), sameNumberAsRead("refundSettledMinor", order.refundSettledMinor ?? null)],
});

// The claim as it stood before this cut: the same document without the record refusal.
const claimBefore = (order: any) => ({
  id: order.id,
  status: order.status,
  AND: [sameNumberAsRead("refundSettledMinor", order.refundSettledMinor ?? null)],
});

const closeWith = async (where: any, order: any) => {
  const written = await prisma.orders.updateMany({
    where,
    data: { status: "Cancelled", ...settledRefundRecord(order, new Date()) },
  });
  return written.count;
};

const read = async (rowId: string) =>
  prisma.orders.findUnique({ where: { id: rowId }, select: { status: true, refundStatus: true, refundOwedMinor: true, refundedMinor: true, refundSettledMinor: true } });

describe("the provider-close claim, against a real server", () => {
  it("claims a row with no record in either shape the collection holds", async () => {
    await prisma.orders.create({ data: row(ROWS.absent) });
    await prisma.orders.create({ data: row(ROWS.null, { refundStatus: null }) });
    for (const rowId of [ROWS.absent, ROWS.null]) {
      const order = await prisma.orders.findUnique({ where: { id: rowId } });
      expect(await closeWith(claimNow(order), order)).toBe(1);
      const after = await read(rowId);
      expect(after.status).toBe("Cancelled");
      expect(after.refundStatus).toBe("refunded");
    }
  });

  it("claims a row whose figure columns are written as zero or as null, which is no record at all", async () => {
    await prisma.orders.create({
      data: row(ROWS.zeroFigures, { refundedMinor: 0, refundOwedMinor: 0, refundSettledMinor: 0 }),
    });
    await prisma.orders.create({
      data: row(ROWS.nullFigures, { refundedMinor: null, refundOwedMinor: null, refundSettledMinor: null }),
    });
    for (const rowId of [ROWS.zeroFigures, ROWS.nullFigures]) {
      const order = await prisma.orders.findUnique({ where: { id: rowId } });
      expect(await closeWith(claimNow(order), order)).toBe(1);
      const after = await read(rowId);
      expect(after.status).toBe("Cancelled");
      expect(after.refundStatus).toBe("refunded");
    }
  });

  it("refuses a row a case owns, and the refusal is the record term, not the marker pin", async () => {
    await prisma.orders.create({
      data: row(ROWS.manualPending, { refundStatus: "manual_pending", refundOwedMinor: 12500, refundedMinor: 0 }),
    });
    await prisma.orders.create({
      data: row(ROWS.refunded, { refundStatus: "refunded", refundedMinor: 25000, refundSettledMinor: 25000 }),
    });

    // BEFORE: the claim as it stood still matches the case-owned row, and the write clears
    // the figure and the state the case is holding. This is the defect the term closes.
    const caseOwned = await prisma.orders.findUnique({ where: { id: ROWS.manualPending } });
    expect(await closeWith(claimBefore(caseOwned), caseOwned)).toBe(1);
    const overwritten = await read(ROWS.manualPending);
    expect(overwritten.status).toBe("Cancelled");
    expect(overwritten.refundStatus).toBe("refunded");
    expect(overwritten.refundOwedMinor).toBe(null);

    // AFTER: with the record term the same row is not claimed at all, and keeps what the case
    // recorded. The row is put back the way the case left it first, so this measures the claim
    // rather than the previous write.
    await prisma.orders.update({
      where: { id: ROWS.manualPending },
      data: { status: "pending_payment", refundStatus: "manual_pending", refundOwedMinor: 12500, refundedMinor: 0, refundSettledMinor: null },
    });
    const restored = await prisma.orders.findUnique({ where: { id: ROWS.manualPending } });
    expect(await closeWith(claimNow(restored), restored)).toBe(0);
    const kept = await read(ROWS.manualPending);
    expect(kept.status).toBe("pending_payment");
    expect(kept.refundStatus).toBe("manual_pending");
    expect(kept.refundOwedMinor).toBe(12500);
    expect(kept.refundSettledMinor).toBe(null);

    // A row whose refund already settled is refused the same way.
    const settled = await prisma.orders.findUnique({ where: { id: ROWS.refunded } });
    expect(await closeWith(claimNow(settled), settled)).toBe(0);
    expect((await read(ROWS.refunded)).refundStatus).toBe("refunded");
  });
  // The arm this cut adds, measured on the server rather than asserted as a shape: a pending record
  // is claimed only when it carries the identity the obligation that wrote it handed back to the
  // close. Without a case here the one term that separates this fix from a relaxation would never
  // reach a database.
  it("claims the pending record its own obligation wrote, and refuses the same record written by another run", async () => {
    const mine = "run-that-is-closing" as RefundWriterIdentity;
    const theirs = "run-from-an-earlier-attempt";
    const ownPending = id();
    const otherPending = id();
    const barePending = id();
    const settledWithIdentity = id();
    const clean = id();
    await prisma.orders.create({ data: row(ownPending, { refundStatus: "pending", refundWriterId: mine }) });
    await prisma.orders.create({ data: row(otherPending, { refundStatus: "pending", refundWriterId: theirs }) });
    await prisma.orders.create({ data: row(barePending, { refundStatus: "pending" }) });
    await prisma.orders.create({ data: row(settledWithIdentity, { refundStatus: "refunded", refundWriterId: mine }) });
    await prisma.orders.create({ data: row(clean) });

    // The record this run wrote: claimed, so the close that follows the send still closes.
    const own = await prisma.orders.findUnique({ where: { id: ownPending } });
    expect(await closeWith(claimNow(own, mine), own)).toBe(1);
    expect((await read(ownPending)).status).toBe("Cancelled");

    // An earlier attempt's pending record: refused. Accepting "pending" on its own would claim this
    // row, and that is row 3806 arriving from the other side.
    const other = await prisma.orders.findUnique({ where: { id: otherPending } });
    expect(await closeWith(claimNow(other, mine), other)).toBe(0);
    expect((await read(otherPending)).status).toBe("pending_payment");

    // A pending record written before the identity existed: refused the same way.
    const bare = await prisma.orders.findUnique({ where: { id: barePending } });
    expect(await closeWith(claimNow(bare, mine), bare)).toBe(0);

    // The identity does not make a settled record claimable.
    const settledRow = await prisma.orders.findUnique({ where: { id: settledWithIdentity } });
    expect(await closeWith(claimNow(settledRow, mine), settledRow)).toBe(0);

    // A row with no record at all is still claimed, identity or not.
    const plain = await prisma.orders.findUnique({ where: { id: clean } });
    expect(await closeWith(claimNow(plain, mine), plain)).toBe(1);

    // And a close given no identity claims no pending record at all.
    const noIdentity = await prisma.orders.findUnique({ where: { id: otherPending } });
    expect(await closeWith(claimNow(noIdentity), noIdentity)).toBe(0);
  });
});

