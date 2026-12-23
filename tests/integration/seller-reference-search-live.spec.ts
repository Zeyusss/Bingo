/**
 * The seller's order search, driven with the reference its own table prints.
 *
 * The seller list prints `orderReferenceOf(row)` in the column headed "Order ID", which is the
 * row's own `orderNumber` - whatever shape that label has. The search parsed only a numeric
 * sequence and rebuilt it, and its other arm needed six or more hex characters, so a label of
 * any other shape produced no clause at all: the search ran, kept the buyer-name arm, found
 * nothing and printed the empty state. Row 3783.
 *
 * This drives the search's own clause against a real server rather than asserting its shape:
 * the row is seeded with the label the table prints, and the query the handler builds has to
 * find it. The BEFORE is the handler's query as it stood - the name arm alone - and it has to
 * find nothing, or the term was never the problem.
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
  parsed.pathname = "/bingo_test_seller_reference_search";
  return parsed.toString();
})();

const id = () => crypto.randomBytes(12).toString("hex");

// The label the register measured on the running stack, and the shape that produced it: a
// shop-scoped reference rather than the ORD-<sequence> this tree allocates.
const PRINTED_REFERENCE = "ORD-MIZAN-mxzu631a";
const OTHER_ORDER_NUMBER = "ORD-1042";
const ORDER = id();
const OTHER_ORDER = id();
const shopId = id();
const userId = id();

let prisma: any;
let orderIdSearchClause: any;
let orderNumberFromTerm: any;

beforeAll(async () => {
  assertTestDatabase(isolatedUrl, "tests/integration/seller-reference-search-live.spec.ts");
  if (!hasReplicaSet) {
    throw new Error(
      "test:integration needs MONGO_TEST_URL pointing at a replica set, for example " +
        "'mongodb://localhost:27017/bingo_test?replicaSet=rs0&directConnection=true'.",
    );
  }
  process.env.DATABASE_URL = isolatedUrl;
  prisma = require("@packages/libs/prisma").default;
  ({ orderIdSearchClause } = require("../../apps/order-service/src/utils/order-list-filters"));
  ({ orderNumberFromTerm } = require("@packages/utils/order-number"));
  try {
    await prisma.$runCommandRaw({ drop: "orders" });
  } catch {
    // It was not there, which is the state this spec wants.
  }
});

afterAll(async () => {
  if (prisma) await prisma.$disconnect();
});

const row = (rowId: string, orderNumber: string) => ({
  id: rowId,
  shopId,
  userId,
  products: [],
  total: 250,
  status: "Paid",
  isDeleted: false,
  orderNumber,
});

const find = async (term: string, withTheClause: boolean) => {
  // The handler's own query: the shop, the soft-deleted rows out, and an OR of the arms. The
  // buyer-name arm is the one it always had; `orderIdSearchClause` is the part under test.
  const nameArm = { user: { is: { name: { contains: term, mode: "insensitive" } } } };
  const arms = withTheClause ? [...orderIdSearchClause(term), nameArm] : [nameArm];
  const rows = await prisma.orders.findMany({
    where: { shopId, isDeleted: false, OR: arms },
    select: { id: true, orderNumber: true },
  });
  return rows.map((r: any) => r.id).sort();
};

describe("the seller's search, driven with the reference the table prints", () => {
  it("finds the row by the label, and the query as it stood found nothing", async () => {
    await prisma.orders.create({ data: row(ORDER, PRINTED_REFERENCE) });
    await prisma.orders.create({ data: row(OTHER_ORDER, OTHER_ORDER_NUMBER) });

    // The parse: the number arm understands a sequence and this is not one, and the term is not
    // hex, so the clause list was empty before this cut.
    expect(orderNumberFromTerm(PRINTED_REFERENCE)).toBe(null);

    // BEFORE: the handler's query without a clause found nothing, which is the empty state the
    // seller saw over an order their own table was printing.
    expect(await find(PRINTED_REFERENCE, false)).toEqual([]);

    // AFTER: it finds the row.
    expect(await find(PRINTED_REFERENCE, true)).toEqual([ORDER]);

    // And the search still answers the number it always did, so the new arm did not take the
    // number arm's place.
    expect(await find(OTHER_ORDER_NUMBER, true)).toEqual([OTHER_ORDER]);
  });
});
