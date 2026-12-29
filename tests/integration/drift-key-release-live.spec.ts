/**
 * Row 3837, the seam, against a real replica set.
 *
 * The unit cases for this cut run the writer against a double that answers `{ count: 1 }` whatever
 * the where says, so they cannot see a where that matches nothing - and the first version of this cut
 * shipped exactly that: the writer pinned `refundSettledIds: { has: <drift key> }` while the clear
 * writes that key to `refundAttributedDriftKeys`, so a release of a drift-attributed refund answered
 * `conflict` for ever while the marker stayed where it was. The unit suite was green.
 *
 * So this spec drives the real client with the row shape the clear actually writes, and asserts the
 * row after rather than the arguments of a call.
 */
const url = process.env.MONGO_TEST_URL ?? "";
const crypto = require("crypto");

const DRIFT_KEY = "drift:pi_live:10000";
let prisma: any;
let lowerSettledMarkerForFailedRefund: any;

const oid = () => crypto.randomBytes(12).toString("hex");

beforeAll(async () => {
  if (!/replicaSet|mongodb\+srv/.test(url)) throw new Error("need a replica set in MONGO_TEST_URL");
  process.env.DATABASE_URL = url;
  prisma = require("@packages/libs/prisma").default;
  lowerSettledMarkerForFailedRefund = require("../../apps/order-service/src/utils/order-refund-record")
    .lowerSettledMarkerForFailedRefund;
});

afterAll(async () => {
  if (prisma) await prisma.$disconnect();
});

const makeOrder = async (over: Record<string, any> = {}) => {
  const row = await prisma.orders.create({
    data: {
      userId: oid(),
      shopId: oid(),
      total: 300,
      status: "Cancelled",
      paymentMethod: "Credit Card",
      paymentIntentId: "pi_live",
      refundStatus: "manual",
      refundSettledMinor: 10000,
      refundSettledMovements: [
        {
          refundId: "re_1",
          amountMinor: 10000,
          landedMinor: 10000,
          paymentIntentId: "pi_live",
          driftKey: DRIFT_KEY,
        },
      ],
      refundAttributedDriftKeys: [DRIFT_KEY],
      refundSettledIds: [],
      refundFailedIds: [],
      ...over,
    },
  });
  return row;
};

it("releases a drift-attributed movement on the shape the clear writes", async () => {
  const row = await makeOrder();

  const result = await prisma.$transaction(async (tx: any) =>
    lowerSettledMarkerForFailedRefund({
      tx,
      orderId: row.id,
      refundId: "re_1",
      amountMinor: 10000,
      paymentIntentId: "pi_live",
    }),
  );

  expect(result).toEqual({ ok: true, settledMinor: 0, releasedMinor: 10_000 });

  const after = await prisma.orders.findUnique({ where: { id: row.id } });
  expect(after.refundSettledMinor).toBe(0);
  expect(after.refundSettledMovements).toEqual([]);
  expect(after.refundAttributedDriftKeys).toEqual([]);
  expect(after.refundFailedIds).toContain("re_1");
});

it("releases a pre-deploy movement whose key sits on the settled ids", async () => {
  const row = await makeOrder({
    refundAttributedDriftKeys: [],
    refundSettledIds: [DRIFT_KEY],
  });

  const result = await prisma.$transaction(async (tx: any) =>
    lowerSettledMarkerForFailedRefund({
      tx,
      orderId: row.id,
      refundId: "re_1",
      amountMinor: 10000,
      paymentIntentId: "pi_live",
    }),
  );

  expect(result).toEqual({ ok: true, settledMinor: 0, releasedMinor: 10_000 });
  const after = await prisma.orders.findUnique({ where: { id: row.id } });
  expect(after.refundSettledIds).toEqual([]);
  expect(after.refundSettledMinor).toBe(0);
});

// A module, not a script. Without an `export` this file's top-level `const`s are globals, and
// `scripts/typecheck-changed-specs.js` compiles the changed specs in one program - so two such
// specs changing in the same pull redeclare each other's `url`, `crypto` and `prisma` and the
// check reds on a tree that runs green. This line is what makes the file its own scope.
export {};
