/**
 * The order log's (orderId, seq) unique index, against a real server.
 *
 * `tests/unit/order-event-seq-unique-index.spec.ts` pins what the schema declares and what
 * the writer does with a P2002, and neither of those is the thing this row was about: the
 * register's real-client rule exists because #1020 merged green and was broken at runtime.
 * #2239 declared the arm and said so in its own body - "No case inserts a duplicate against
 * a real collection, because that needs a mongod ... the storage arm is declared and not
 * exercised" - and "declared and not exercised" is the shape that reads as covered for a
 * year.
 *
 * So this measures the deploy's own step. `prisma db push` builds the index from the schema
 * against this spec's database, and then two events are written at one (orderId, seq):
 *
 *   - the second is refused, and refused with P2002 rather than by throwing for some other
 *     reason, because the writer's retry rule turns on that code and on nothing else;
 *   - the row that survives is the first one, by its own content rather than by a count. A
 *     count of one is true of either row, so it proves nothing about which write landed.
 *
 * Both rows carry different `idempotencyKey`s on purpose: that column is unique too, and a
 * case that tripped it would report P2002 while measuring a different constraint.
 *
 * Skipped on a box without a replica set: it throws in beforeAll with the message the other
 * live specs use rather than skipping itself, because scripts/jest-integration-floor.js turns
 * a skipped case into a failed run.
 *
 *   MONGO_TEST_URL='mongodb://localhost:27017/bingo_test?replicaSet=rs0&directConnection=true' npm run test:integration
 */
const { assertTestDatabase } = require("../support/test-database");
const { execFileSync } = require("node:child_process");
const crypto = require("crypto");
const path = require("node:path");

const url = process.env.MONGO_TEST_URL ?? "";
const hasReplicaSet = /replicaSet|mongodb\+srv/.test(url);

// Built from the URL whatever the replica-set answer, so assertTestDatabase reads the real name.
// Returning "" here made every refusal say "the connection string names no database" about a URL
// that named one, which sends the reader to the wrong fix.
const isolatedUrl = (() => {
  if (!url) return "";
  try {
    const parsed = new URL(url);
    parsed.pathname = "/bingo_test_order_event_seq_unique";
    return parsed.toString();
  } catch {
    return "";
  }
})();

// ObjectId-shaped, because the schema stores order_events._id and orderId as ObjectId.
const id = () => crypto.randomBytes(12).toString("hex");

const ORDER = id();
const FIRST = id();
const SECOND = id();

let prisma: any;

beforeAll(async () => {
  // The replica-set refusal first, because it is the one a reader can act on: with no URL at
  // all, assertTestDatabase answers "the connection string names no database", which is true
  // and points at the wrong thing. Both throw rather than skip - a skipped live spec is a spec
  // that did not run, which is the coverage this file exists to stop pretending to have.
  if (!hasReplicaSet) {
    throw new Error(
      "test:integration needs MONGO_TEST_URL pointing at a replica set, for example " +
        "'mongodb://localhost:27017/bingo_test?replicaSet=rs0&directConnection=true'. " +
        "Without it this case does not run, and a skip would read as covered.",
    );
  }
  assertTestDatabase(isolatedUrl, "tests/integration/order-event-seq-unique-live.spec.ts");
  // Empty first, because this collection is the one the index is built over: a run that left a
  // duplicate behind would make the NEXT run's `db push` fail to build the index - the deploy's
  // own refusal, arriving in a spec that looks broken. It also makes the file re-runnable,
  // which a live spec has to be. Through Prisma's own client rather than the driver package:
  // the installed driver fails this server's metadata handshake, and the client the spec already
  // uses is the one every other live spec uses to clear what it writes.
  process.env.DATABASE_URL = isolatedUrl;
  prisma = require("@packages/libs/prisma").default;
  try {
    await prisma.$runCommandRaw({ drop: "order_events" });
  } catch {
    // It was not there, which is the state this spec wants.
  }
  // The deploy's own step, against this spec's database: `db push` builds the index from
  // prisma/schema.prisma. Creating the index here by hand instead would measure an index this
  // file wrote, which is not the claim - the claim is that the schema's index refuses the write.
  execFileSync(path.join(__dirname, "../../node_modules/.bin/prisma"), ["db", "push", "--skip-generate", "--accept-data-loss"], {
    env: { ...process.env, DATABASE_URL: isolatedUrl },
    stdio: "pipe",
  });
});

afterAll(async () => {
  if (prisma) await prisma.$disconnect();
});

const event = (rowId: string, marker: string, idempotencyKey: string) => ({
  id: rowId,
  orderId: ORDER,
  seq: 1,
  kind: "payment_settle",
  actorType: "system",
  idempotencyKey,
  data: { marker },
});

describe("the (orderId, seq) unique index, against a real server", () => {
  it("refuses a second event at one seq, with P2002, and keeps the first row", async () => {
    await prisma.order_events.create({ data: event(FIRST, "first", `seq-unique-first-${ORDER}`) });

    let refusal: any = null;
    try {
      await prisma.order_events.create({ data: event(SECOND, "second", `seq-unique-second-${ORDER}`) });
    } catch (error) {
      refusal = error;
    }

    // The code, not just "it threw": withOrderEvent retries on a write conflict and treats
    // P2002 as a different fact, so a case that accepted any throw would pass on a timeout.
    expect(refusal).not.toBeNull();
    expect(refusal?.code).toBe("P2002");

    // Which row survived, by its own content. A count of one is true of either row.
    const rows = await prisma.order_events.findMany({ where: { orderId: ORDER }, select: { id: true, data: true } });
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(FIRST);
    expect(rows[0].data).toEqual({ marker: "first" });
  });

  it("is the index the schema declares, and the server holds it as unique", async () => {
    // The second half of the tie: the first case would pass over any index on the pair, and the
    // schema could stop declaring the unique one while a hand-built index kept the case green.
    const reply: any = await prisma.$runCommandRaw({ listIndexes: "order_events" });
    // listIndexes answers one cursor document per index, so the batch IS the list.
    const indexes: any[] = reply?.cursor?.firstBatch ?? [];
    const pair = indexes.find((index) => index.key && index.key.orderId === 1 && index.key.seq === 1);
    expect(pair).toBeTruthy();
    expect(pair.unique).toBe(true);
    // And the plain index on the same pair is gone, which is the schema's own claim: a unique
    // index answers every lookup the plain one did, and two indexes on one key is a second
    // thing to keep true.
    expect(indexes.filter((index) => index.key && index.key.orderId === 1 && index.key.seq === 1)).toHaveLength(1);
  });
});
