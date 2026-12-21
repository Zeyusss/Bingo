// A row that has no version, and the first append that should give it one.
//
// `orders.stateVersion` is declared a required `Int` with a default of 0, but two shapes exist in
// the data that the schema does not describe: a row written before the column existed holds no
// version at all, and a row holding BSON null decodes to the schema default 0 on read. Both reach
// the writer's increment arm, and that arm is Prisma's `{ increment: 1 }`, which on Mongo compiles
// to a pipeline `$set` of `$add: ["$stateVersion", 1]` - and `$add` on a null or missing field
// yields null. The update matches one row, modifies one row, throws nothing, and the transaction
// commits with the version still missing. The row never acquires a version, every later append on
// it stays on the unguarded path, and `stateVersion` never separates two writers.
//
// Measured on a replica set before this case existed: on both shapes the update answered
// matched 1, modified 1, the event insert landed, the transaction committed, and the row still
// read `stateVersion: null`. So this is not a throw to catch, it is a write that has to produce a
// number.
import { randomBytes } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { asTransactionHandle } from "../helpers/interactive-transaction-fixture";

jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: { get: jest.fn(), set: jest.fn() } }));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

const { assertTestDatabase } = require("../support/test-database");

const id = () => randomBytes(12).toString("hex");
const buyerId = id(), sellerId = id(), shopId = id();
/** A row written before the column existed: `stateVersion` is not there at all. */
const absentId = id();
/** A row holding BSON null in a column the schema declares required. */
const nullId = id();
const at = new Date("2026-12-01T10:00:00Z");

let db: PrismaClient;
let events: typeof import("../../apps/order-service/src/utils/order-events");

beforeAll(async () => {
  const url = process.env.MONGO_TEST_URL ?? process.env.DATABASE_URL;
  assertTestDatabase(url, "order version write test");
  if (!/^mongodb:\/\/(127\.0\.0\.1|localhost):\d+\/bingo_(integration_)?test\?/.test(url ?? "")) {
    throw new Error("Run with the local replica set from test:integration:mongo or the CI scratch database.");
  }
  process.env.DATABASE_URL = url;
  db = require("@packages/libs/prisma").default;
  events = require("../../apps/order-service/src/utils/order-events");

  await db.users.create({ data: { id: buyerId, name: "Scratch buyer", email: `${buyerId}@example.test`, password: "unused" } });
  await db.sellers.create({ data: {
    id: sellerId, name: "Scratch seller", email: `${sellerId}@example.test`, country: "EG",
    password: "unused", phone_number: `scratch-${sellerId}`,
  } });
  await db.shops.create({ data: { id: shopId, name: "Scratch shop", slug: shopId, address: "Scratch", sellerId, category: [], isDeleted: false } });

  const common = {
    _id: { $oid: "" }, userId: { $oid: buyerId }, shopId: { $oid: shopId },
    status: "pending_payment", deliveryStatus: "Ordered", paymentMethod: "Credit Card", total: 250,
    stateProjection: null, isDeleted: false, createdAt: { $date: at.toISOString() }, updatedAt: { $date: at.toISOString() },
  };
  // Seeded raw, because neither shape can be written through the typed client: the schema
  // applies the default to an absent column and refuses null on a required one.
  await db.$runCommandRaw({
    insert: "orders",
    documents: [
      { ...common, _id: { $oid: absentId } },
      { ...common, _id: { $oid: nullId }, stateVersion: null },
    ],
  });
}, 60000);

afterAll(async () => {
  await db.$runCommandRaw({ delete: "order_events", deletes: [{ q: { orderId: { $in: [{ $oid: absentId }, { $oid: nullId }] } }, limit: 0 }] });
  await db.$runCommandRaw({ delete: "orders", deletes: [{ q: { _id: { $in: [{ $oid: absentId }, { $oid: nullId }] } }, limit: 0 }] });
  await db.shops.deleteMany({ where: { id: shopId } });
  await db.sellers.deleteMany({ where: { id: sellerId } });
  await db.users.deleteMany({ where: { id: buyerId } });
  await db.$disconnect();
});

/** The row as the database holds it, without the schema's default standing in for a missing field. */
const storedVersion = async (orderId: string) => {
  const answer: any = await db.$runCommandRaw({
    find: "orders",
    filter: { _id: { $oid: orderId } },
    projection: { stateVersion: 1 },
  });
  const row = (answer?.cursor?.firstBatch ?? [])[0];
  return row === undefined ? "NO ROW" : Object.prototype.hasOwnProperty.call(row, "stateVersion") ? row.stateVersion : "ABSENT";
};

describe("the first append on a row with no version", () => {
  it("gives an absent stateVersion the number 1", async () => {
    const result = await db.$transaction((tx) =>
      events.recordOrderEvent(
        tx,
        { orderId: absentId, kind: "packed", actorType: "seller", discriminator: "no-version-case", at },
        { where: { id: absentId }, data: { deliveryStatus: "Packed" } },
      ),
    );
    expect(result).toEqual({ count: 1, seq: 1 });
    // The whole point: a row that had no version holds one, and it is the seq the event took.
    expect(await storedVersion(absentId)).toBe(1);
  });

  it("gives a null stateVersion the number 1", async () => {
    const result = await db.$transaction((tx) =>
      events.recordOrderEvent(
        tx,
        { orderId: nullId, kind: "packed", actorType: "seller", discriminator: "null-version-case", at },
        { where: { id: nullId }, data: { deliveryStatus: "Packed" } },
      ),
    );
    expect(result).toEqual({ count: 1, seq: 1 });
    expect(await storedVersion(nullId)).toBe(1);
  });

  it("still increments a row that already has a version", async () => {
    const versionedId = id();
    await db.$runCommandRaw({
      insert: "orders",
      documents: [{
        _id: { $oid: versionedId }, userId: { $oid: buyerId }, shopId: { $oid: shopId },
        status: "pending_payment", deliveryStatus: "Ordered", paymentMethod: "Credit Card", total: 250,
        stateProjection: null, isDeleted: false, stateVersion: 4,
        createdAt: { $date: at.toISOString() }, updatedAt: { $date: at.toISOString() },
      }],
    });
    try {
      const result = await db.$transaction((tx) =>
        events.recordOrderEvent(
          tx,
          { orderId: versionedId, kind: "packed", actorType: "seller", discriminator: "versioned-case", at },
          { where: { id: versionedId }, data: { deliveryStatus: "Packed" } },
        ),
      );
      expect(result).toEqual({ count: 1, seq: 5 });
      expect(await storedVersion(versionedId)).toBe(5);
    } finally {
      await db.$runCommandRaw({ delete: "order_events", deletes: [{ q: { orderId: { $oid: versionedId } }, limit: 0 }] });
      await db.$runCommandRaw({ delete: "orders", deletes: [{ q: { _id: { $oid: versionedId } }, limit: 0 }] });
    }
  });
});

// The number the write answers, and the reply it refuses. The unit doubles cannot settle either
// question: only a real server says which image `findAndModify` with `new: true` returns, and a
// plausible off-by-one here passes every unit test.
describe("the number the version write answers", () => {
  it("answers the version the row holds after the write, not the one the caller computed", async () => {
    const rowId = id();
    await db.$runCommandRaw({
      insert: "orders",
      documents: [{
        _id: { $oid: rowId }, userId: { $oid: buyerId }, shopId: { $oid: shopId },
        status: "pending_payment", deliveryStatus: "Ordered", paymentMethod: "Credit Card", total: 250,
        stateProjection: null, isDeleted: false,
        createdAt: { $date: at.toISOString() }, updatedAt: { $date: at.toISOString() },
      }],
    });
    try {
      // No version at all: the pipeline's `$ifNull` counts it as zero, so the post-image holds 1.
      // The write runs where the writer requires it to: inside the interactive transaction that
      // owns the event it belongs to.
      expect(await db.$transaction((tx) => events.advanceVersion(tx, rowId, 1))).toBe(1);
      expect(await storedVersion(rowId)).toBe(1);
      // The next write answers 2 - the row's version after the write, not the 1 computed on the way in.
      expect(await db.$transaction((tx) => events.advanceVersion(tx, rowId, 2))).toBe(2);
      expect(await storedVersion(rowId)).toBe(2);
    } finally {
      await db.$runCommandRaw({ delete: "orders", deletes: [{ q: { _id: { $oid: rowId } }, limit: 0 }] });
    }
  });

  it("refuses a reply whose version did not move", async () => {
    // The empty reply a double following the old guard sentence produced: a row with no version, which
    // reads as a successful write to anything that does not look at the number.
    const emptyReply = asTransactionHandle({ $runCommandRaw: async () => ({ value: {} }) });
    await expect(events.advanceVersion(emptyReply, id(), 1)).rejects.toThrow(/holding no version/);
  });

  it("refuses the write when the row is already past the caller's number, instead of answering it", async () => {
    // A row already at 5 and a caller that computed 1: another writer moved this order after the
    // caller read it, and took a number the log now holds. The write would land on 6 while the
    // caller's event row carries 1, and the projection reads `orderBy seq desc take 1` - so the
    // chain's head becomes whichever of the two rows that order returns. The refusal is what makes
    // the caller's transaction abort, and that abort is where the duplicate is stopped.
    //
    // This case used to assert the opposite, and its comment said so in as many words: "the write
    // passes, the row comes out consistent ... Nothing is refused for being ahead." That was the
    // decision before the duplicate seq was measured on a replica set; a row ahead of the caller is
    // exactly the shape in which the caller's number is already in the log.
    //
    // The assertion also pins the fact that distinguishes a refusal from an answer: the pipeline
    // has moved the row by the time the reply is read, so the row reads 6 here and the call throws.
    // In production the caller's transaction rolls that move back with the rest of its work; this
    // direct call has no transaction around it, which is why the row is asserted rather than assumed.
    const rowId = id();
    await db.$runCommandRaw({
      insert: "orders",
      documents: [{
        _id: { $oid: rowId }, userId: { $oid: buyerId }, shopId: { $oid: shopId },
        status: "pending_payment", deliveryStatus: "Ordered", paymentMethod: "Credit Card", total: 250,
        stateProjection: null, isDeleted: false, stateVersion: 5,
        createdAt: { $date: at.toISOString() }, updatedAt: { $date: at.toISOString() },
      }],
    });
    try {
      await expect(db.$transaction((tx) => events.advanceVersion(tx, rowId, 1))).rejects.toThrow(
        /answered 6, past the 1/,
      );
      // The refusal aborts the caller's transaction, and the move the pipeline already made inside
      // it goes back with the rest of the work: the row still reads the 5 it held. That rollback is
      // the point of asserting the version inside a transaction rather than after one - outside one
      // the same throw would leave the row at 6 with no event to explain it.
      expect(await storedVersion(rowId)).toBe(5);
    } finally {
      await db.$runCommandRaw({ delete: "orders", deletes: [{ q: { _id: { $oid: rowId } }, limit: 0 }] });
    }
  });

  it("refuses the root client, so the version cannot move outside the transaction that owns it", async () => {
    // The guard is asserted on the client the service actually uses, not on a double: the root
    // client can write and cannot be a transaction, and a version that moves on it lands in a
    // commit of its own - the event row and the number that dates it would be two writes, and a
    // crash between them is the state the heal exists to repair.
    const rowId = id();
    await db.$runCommandRaw({
      insert: "orders",
      documents: [{
        _id: { $oid: rowId }, userId: { $oid: buyerId }, shopId: { $oid: shopId },
        status: "pending_payment", deliveryStatus: "Ordered", paymentMethod: "Credit Card", total: 250,
        stateProjection: null, isDeleted: false, stateVersion: 1,
        createdAt: { $date: at.toISOString() }, updatedAt: { $date: at.toISOString() },
      }],
    });
    try {
      await expect(events.advanceVersion(db as any, rowId, 2)).rejects.toThrow(/not an interactive transaction/);
      // Refused before the command: the row still holds the version it was seeded with.
      expect(await storedVersion(rowId)).toBe(1);
    } finally {
      await db.$runCommandRaw({ delete: "orders", deletes: [{ q: { _id: { $oid: rowId } }, limit: 0 }] });
    }
  });
});
