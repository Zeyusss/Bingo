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
};
const shopId = id();
const userId = id();

let prisma: any;
let providerCloseNeedsNoRefundRecord: any;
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
const claimNow = (order: any) => ({
  id: order.id,
  status: order.status,
  AND: [providerCloseNeedsNoRefundRecord(), sameNumberAsRead("refundSettledMinor", order.refundSettledMinor ?? null)],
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
});
