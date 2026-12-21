// An order's log stored under both id types, which is what six live orders carry.
//
// `order_events.orderId` is `@db.ObjectId`, so every typed read casts the filter to an ObjectId
// and a row holding a plain string can never match it. The live rows hold the whole log twice:
// once as strings, then again as ObjectIds with a suffix on the idempotency key minutes later.
// Where the ObjectId copy is the superset that costs nothing, and where it is not - the newest
// fact exists only under the string - a reader that sees one type reads the log short, and the
// short answer is the number the next append takes.
//
// The case that fails without the fix is the second one: a row whose log runs to seq 3 under the
// string key and nowhere else. The typed read answers 0, the writer reads the row's version (1),
// takes seq 2, and appends a second fact at a number the log already holds. Nothing in the
// database refuses that, and the version then says 2 about a log that runs to 3.
import { randomBytes } from "node:crypto";
import type { PrismaClient } from "@prisma/client";

jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: { get: jest.fn(), set: jest.fn() } }));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

const { assertTestDatabase } = require("../support/test-database");

const id = () => randomBytes(12).toString("hex");
const buyerId = id(), sellerId = id(), shopId = id();
/** The order shaped like ORD-1089: string log [1,2], ObjectId log [1,2,3]. */
const residueId = id();
/** The order whose newest fact exists only under the string key: string log [1,2,3], no copy. */
const stringOnlyId = id();
/** The order with two different facts at one seq under one id type. */
const conflictId = id();
const at = new Date("2026-12-01T10:00:00Z");
const kinds = ["order_placed", "payment_settled", "shipped"];

let db: PrismaClient;
let events: typeof import("../../apps/order-service/src/utils/order-events");
let logRows: typeof import("../../apps/order-service/src/utils/order-log-rows");

/** One event document as the database holds it, with the id type it is asked to hold. */
const eventDoc = (orderId: string, seq: number, key: string, asObjectId: boolean) => ({
  orderId: asObjectId ? { $oid: orderId } : orderId,
  seq,
  at: { $date: at.toISOString() },
  kind: kinds[seq - 1] ?? "shipped",
  actorType: "system",
  idempotencyKey: key,
  data: {},
});

const insertEvents = async (documents: ReturnType<typeof eventDoc>[]) => {
  await db.$runCommandRaw({ insert: "order_events", documents });
};

/** The log as the database holds it, both id types, independent of the module under test. */
type RawLogRow = { seq: number; kind: string; idempotencyKey: string; stringKeyed: boolean };
const rawLog = async (orderId: string): Promise<RawLogRow[]> => {
  const answer: any = await db.$runCommandRaw({
    find: "order_events",
    filter: { orderId: { $in: [{ $oid: orderId }, orderId] } },
    sort: { seq: 1 },
  });
  return ((answer?.cursor?.firstBatch ?? []) as any[]).map((row) => ({
    seq: Number(row.seq),
    kind: String(row.kind),
    idempotencyKey: String(row.idempotencyKey),
    stringKeyed: typeof row.orderId === "string",
  }));
};

beforeAll(async () => {
  const url = process.env.MONGO_TEST_URL ?? process.env.DATABASE_URL;
  assertTestDatabase(url, "order log both keys test");
  if (!/^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\/bingo_(integration_)?test\?/.test(url ?? "")) {
    throw new Error("Run with the local replica set from test:integration:mongo or the CI scratch database.");
  }
  process.env.DATABASE_URL = url;
  db = require("@packages/libs/prisma").default;
  events = require("../../apps/order-service/src/utils/order-events");
  logRows = require("../../apps/order-service/src/utils/order-log-rows");

  await db.users.create({ data: { id: buyerId, name: "Scratch buyer", email: `${buyerId}@example.test`, password: "unused" } });
  await db.sellers.create({ data: {
    id: sellerId, name: "Scratch seller", email: `${sellerId}@example.test`, country: "EG",
    password: "unused", phone_number: `scratch-${sellerId}`,
  } });
  await db.shops.create({ data: { id: shopId, name: "Scratch shop", slug: shopId, address: "Scratch", sellerId, category: [], isDeleted: false } });
  const common = { userId: buyerId, shopId, status: "Paid", deliveryStatus: "Packed", paymentMethod: "Credit Card", total: 250 };
  for (const orderId of [residueId, stringOnlyId, conflictId]) {
    await db.orders.create({ data: { id: orderId, ...common, stateVersion: 1, lastEventAt: at, stateProjection: null } as any });
  }

  // ORD-1089's shape: the string copies first, the ObjectId copies with ":o" on the key after.
  await insertEvents([
    eventDoc(residueId, 1, `order_placed:${residueId}:created:v0`, false),
    eventDoc(residueId, 2, `payment_settled:${residueId}:paid:v1`, false),
    eventDoc(residueId, 1, `order_placed:${residueId}:created:v0:o`, true),
    eventDoc(residueId, 2, `payment_settled:${residueId}:paid:v1:o`, true),
    eventDoc(residueId, 3, `cancelled:${residueId}:cancelled:v2:o`, true),
  ]);
  // The newest fact under the string key only.
  await insertEvents([
    eventDoc(stringOnlyId, 1, `order_placed:${stringOnlyId}:created:v0`, false),
    eventDoc(stringOnlyId, 2, `payment_settled:${stringOnlyId}:paid:v1`, false),
    eventDoc(stringOnlyId, 3, `cancelled:${stringOnlyId}:cancelled:v2`, false),
  ]);
  // Two different facts at seq 2, both ObjectId-keyed.
  await insertEvents([
    eventDoc(conflictId, 1, `order_placed:${conflictId}:created:v0`, true),
    eventDoc(conflictId, 2, `payment_settled:${conflictId}:paid:v1`, true),
    eventDoc(conflictId, 2, `cancelled:${conflictId}:cancelled:v1`, true),
  ]);
}, 60000);

afterAll(async () => {
  // Both id types: a typed delete leaves the string rows behind, which is the whole subject here.
  for (const orderId of [residueId, stringOnlyId, conflictId]) {
    await db.$runCommandRaw({
      delete: "order_events",
      deletes: [{ q: { orderId: { $in: [{ $oid: orderId }, orderId] } }, limit: 0 }],
    });
  }
  await db.orders.deleteMany({ where: { id: { in: [residueId, stringOnlyId, conflictId] } } });
  await db.shops.deleteMany({ where: { id: shopId } });
  await db.sellers.deleteMany({ where: { id: sellerId } });
  await db.users.deleteMany({ where: { id: buyerId } });
  await db.$disconnect();
});

describe("an order's log stored under both id types", () => {
  it("reads the whole log once, collapsing the copy under the other id type", async () => {
    const rows = await logRows.readOrderLog(db, residueId);
    expect(rows.map((row: any) => row.seq)).toEqual([1, 2, 3]);
    // The ObjectId copy is the one the typed writer maintains, so the string rows at the same
    // seq are its shadow and do not appear twice.
    expect(rows.map((row: any) => row.idempotencyKey)).toEqual([
      `order_placed:${residueId}:created:v0:o`,
      `payment_settled:${residueId}:paid:v1:o`,
      `cancelled:${residueId}:cancelled:v2:o`,
    ]);
    // The row the typed read cannot see at all is still there: this is the fact the fix is for.
    expect(rows.filter((row: any) => row.seq === 3)).toHaveLength(1);
  });

  it("takes the log's next number, not the row's, when the newest fact is string-keyed", async () => {
    // Before the fix this is the money defect: the typed read answers 0, the writer reads the
    // row's version (1), takes seq 2, and appends a second fact at a number the log holds.
    const result = await events.recordOrderEventIn(
      db,
      {
        orderId: stringOnlyId,
        kind: "shipped",
        actorType: "system",
        discriminator: "both-keys-case",
        at: new Date(at.getTime() + 60_000),
        data: {},
      },
      { where: { id: stringOnlyId }, data: { deliveryStatus: "Delivered" } },
    );
    expect(result.count).toBe(1);
    // The heal event takes the log's next number (4) and the append takes the one after it (5),
    // which is what the heal's `logHighest + 2` means.
    expect(result.seq).toBe(5);

    const log = await rawLog(stringOnlyId);
    expect(log.map((row) => row.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(log.filter((row) => row.kind === "log_seq_healed")).toHaveLength(1);
    const row = await db.orders.findUnique({ where: { id: stringOnlyId } });
    expect(row?.stateVersion).toBe(5);
  });

  it("refuses a log with two different facts at one seq, naming the seq and both keys", async () => {
    await expect(logRows.readOrderLog(db, conflictId)).rejects.toThrow(
      new RegExp(
        `two different facts at seq 2 - "cancelled:${conflictId}:cancelled:v1" and "payment_settled:${conflictId}:paid:v1"`,
      ),
    );
  });
});
