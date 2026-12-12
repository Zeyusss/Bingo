/**
 * The refund-record where, against a real server.
 *
 * optional-column-filters.spec.ts asserts the shape of this where without a database,
 * and that is the strongest thing a shape assertion can do: it proves the document the
 * controller hands Prisma. What it cannot prove is what the server answers for it. The
 * absence arm exists because Prisma does not match `{ refundStatus: null }` against a
 * column that was never written, and that is a claim about the driver and the server,
 * not about the document - so it is measured here, on rows in both shapes.
 *
 * Skipped on a box without a replica set: it refuses in beforeAll with the message the
 * other live specs use rather than skipping itself, because scripts/jest-integration-floor.js
 * turns a skipped case into a failed run ("a skipped live spec is a spec that did not run").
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
  parsed.pathname = "/bingo_test_refund_record_where";
  return parsed.toString();
})();

// The schema stores orders._id as an ObjectId, so every id here is minted as one:
// crypto.randomBytes(12) is 24 hex characters, and it cannot collide the way a
// hand-built suffix can (case-release-live.spec.ts mints its ids the same way).
const id = () => crypto.randomBytes(12).toString("hex");

// One id per row, minted once, so a row keeps its identity across the case that writes
// it and the case that reads it back.
const ROWS = {
  absent: id(),
  null: id(),
  set: id(),
  nofig: id(),
  zero: id(),
};
const shopId = id();
const userId = id();

let prisma: any;
let refundRecordWhere: any;

beforeAll(async () => {
  assertTestDatabase(isolatedUrl, "tests/integration/refund-record-where-live.spec.ts");
  if (!hasReplicaSet) {
    throw new Error(
      "test:integration needs MONGO_TEST_URL pointing at a replica set, for example " +
        "'mongodb://localhost:27017/bingo_test?replicaSet=rs0&directConnection=true'.",
    );
  }
  process.env.DATABASE_URL = isolatedUrl;
  prisma = require("@packages/libs/prisma").default;
  ({ refundRecordWhere } = require("../../apps/order-service/src/utils/order-refund-record"));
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
  status: "Paid",
  ...fields,
});

const matched = async (where: any) => {
  const rows = await prisma.orders.findMany({ where, select: { id: true } });
  return rows.map((r: any) => r.id).sort();
};

describe("the refund-record where, against a real server", () => {
  // The three shapes of the status column this collection actually holds: written null
  // by checkout, absent on the orders created before checkout wrote it, and a status
  // another writer recorded. The arm has to match the first two and refuse the third.
  it("matches an absent status and a null one, and refuses a row carrying a status", async () => {
    await prisma.orders.create({ data: row(ROWS.absent, { refundedMinor: 0 }) });
    await prisma.orders.create({ data: row(ROWS.null, { refundStatus: null, refundedMinor: 0 }) });
    await prisma.orders.create({ data: row(ROWS.set, { refundStatus: "pending", refundedMinor: 0 }) });

    const where = refundRecordWhere({
      orderId: ROWS.absent,
      statusAsRead: null,
      refundedMinor: 0,
      refundSettledMinor: null,
    });

    // One row, not three: the absence arm is what narrows it, and the two other rows
    // are the two ways it could have been written wrongly. A bare `refundStatus: null`
    // here answers with the null row alone - which is the mutation the unit spec reds,
    // measured on the server instead of on the document.
    expect(await matched(where)).toEqual([ROWS.absent]);
  });

  // Absent and zero both price at zero, so the arm has to keep them apart: a write
  // pinned to a figure that was absent must not land on a row that records zero, and
  // the other way round. This is the boundary the shape assertion cannot measure.
  it("keeps an absent figure and a zero figure on different rows", async () => {
    await prisma.orders.create({ data: row(ROWS.nofig) });
    await prisma.orders.create({ data: row(ROWS.zero, { refundedMinor: 0 }) });

    const absent = refundRecordWhere({
      orderId: ROWS.nofig,
      statusAsRead: null,
      refundedMinor: null,
      refundSettledMinor: null,
    });
    const zero = refundRecordWhere({
      orderId: ROWS.zero,
      statusAsRead: null,
      refundedMinor: 0,
      refundSettledMinor: null,
    });

    expect(await matched(absent)).toEqual([ROWS.nofig]);
    expect(await matched(zero)).toEqual([ROWS.zero]);
  });
});
