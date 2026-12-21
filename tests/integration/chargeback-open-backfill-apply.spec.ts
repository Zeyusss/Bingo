/**
 * The write arm of the chargeback-opening backfill, against a real database.
 *
 * The unit spec beside this one drives `planChargebackOpens`, the decision. It cannot say
 * anything about the write: the script is what calls `recordOrderEventIn`, and nothing in a
 * mock tells a plan that is right from a run that lands nothing. So this spawns the script
 * with `--apply` against the test database and reads the store afterwards.
 *
 * The two claims it holds are the ones the header makes:
 *  - one `chargeback_opened` event per dispute that has none, keyed
 *    `chargeback_opened:<orderId>:dispute:<disputeId>`, dated from the dispute row's own
 *    `openedAt` rather than from the run;
 *  - the order's `lastEventAt` stays at the later of its own stamp and the event's time, so
 *    recording a 2025 opening on an order that moved in 2026 does not move the clock back -
 *    the defect the drive found before `recordOrderEventIn` was fixed.
 *
 * It also holds the decline: a dispute whose order records no dispute at all is counted and
 * printed, and nothing is written for it.
 */
const { assertTestDatabase } = require("../support/test-database");
const { spawnSync } = require("node:child_process");
const { join } = require("node:path");

const url = process.env.MONGO_TEST_URL ?? "";
const root = join(__dirname, "..", "..");

let prisma: any;

const hexId = () =>
  Array.from({ length: 24 }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");

const insert = async (collection: string, document: Record<string, unknown>) => {
  const res: any = await prisma.$runCommandRaw({ insert: collection, documents: [document] });
  if (res.n !== 1) throw new Error(`insert into ${collection} failed: ${JSON.stringify(res)}`);
};

const date = (iso: string) => ({ $date: iso });

// Everything this file writes, so afterAll can take it away again. The plan count it asserts
// ("plan: 2 to write") is read against the whole collection, not against what this run seeded, so
// a second run in the same database would count the first run's rows and read as a broken script.
const seededOrderIds: string[] = [];
const seededDisputeIds: string[] = [];

const makeOrder = async (fields: Record<string, unknown>) => {
  const orderId = hexId();
  seededOrderIds.push(orderId);
  await insert("orders", {
    _id: { $oid: orderId }, stateVersion: 0,
    userId: { $oid: hexId() },
    products: [],
    total: 500,
    status: "Paid",
    paymentMethod: "Card",
    deliveryStatus: "Delivered",
    isDeleted: false,
    createdAt: date("2025-10-01T10:00:00Z"),
    updatedAt: date("2026-12-02T10:00:00Z"),
    ...fields,
  });
  return orderId;
};

const makeDispute = async (fields: Record<string, unknown>) => {
  const disputeId = `dp_${hexId().slice(0, 12)}`;
  seededDisputeIds.push(disputeId);
  await insert("chargeback_disputes", {
    _id: { $oid: hexId() },
    disputeId,
    paymentIntentId: `pi_${hexId().slice(0, 12)}`,
    state: "open",
    providerAmountMinor: null,
    lostMinor: null,
    lostAt: null,
    recordedBy: null,
    decidedAt: null,
    ...fields,
  });
  return disputeId;
};

const openingsFor = async (orderId: string) =>
  (await prisma.order_events.findMany({
    where: { orderId, kind: "chargeback_opened" },
    select: { idempotencyKey: true, at: true, data: true },
  })) as any[];

const orderRow = async (orderId: string) =>
  (await prisma.orders.findUnique({
    where: { id: orderId },
    select: {
      refundStatus: true,
      lastEventAt: true,
      stateVersion: true,
      chargebackLostAt: true,
      // The one place this script changes what a screen says about money: the append folds
      // chargeback_opened into the order's projection, so the buyer's page reads a disputed money
      // state afterwards. The header promises the projection moves; nothing read it.
      stateProjection: true,
    },
  })) as any;

/** The script as the person runs it: its own process, pointed at the test database. */
const runBackfill = (extraArgs: string[] = []) =>
  spawnSync(
    join(root, "node_modules", ".bin", "ts-node"),
    ["-r", "tsconfig-paths/register", "scripts/backfill-chargeback-opens.ts", ...extraArgs],
    {
      cwd: root,
      env: { ...process.env, DATABASE_URL: url },
      encoding: "utf8",
      timeout: 100000,
    },
  );

beforeAll(async () => {
  assertTestDatabase(
    process.env.MONGO_TEST_URL ?? process.env.DATABASE_URL,
    "tests/integration/chargeback-open-backfill-apply.spec.ts",
  );
  if (!/replicaSet|mongodb\+srv/.test(url)) throw new Error("need a replica set in MONGO_TEST_URL");
  process.env.DATABASE_URL = url;
  prisma = require("@packages/libs/prisma").default;
});

// The rows this file seeded, removed by id rather than by scoping the count. Two reasons: the
// assertion is about the plan the script prints for the collection it is pointed at, so scoping it
// would stop testing the thing the run does; and leaving three orders, three disputes and their
// events behind is what made a second local run read as a broken script. Raw deletes because these
// columns are `@db.ObjectId` and a typed filter is cast before it is sent, which would match
// nothing for the plain-string ids this file also writes.
afterAll(async () => {
  if (!prisma) return;
  try {
    if (seededOrderIds.length > 0) {
      const both = [...seededOrderIds.map((id) => ({ $oid: id })), ...seededOrderIds];
      await prisma.$runCommandRaw({
        delete: "order_events",
        deletes: [{ q: { orderId: { $in: both } }, limit: 0 }],
      });
      await prisma.$runCommandRaw({
        delete: "orders",
        deletes: [{ q: { _id: { $in: seededOrderIds.map((id) => ({ $oid: id })) } }, limit: 0 }],
      });
    }
    if (seededDisputeIds.length > 0) {
      await prisma.$runCommandRaw({
        delete: "chargeback_disputes",
        deletes: [{ q: { disputeId: { $in: seededDisputeIds } }, limit: 0 }],
      });
    }
  } finally {
    await prisma.$disconnect();
  }
});

it("records one opening per dispute, keeps the order's clock at the later of the two, and writes nothing for a row whose columns deny it", async () => {
  // Two repairable orders: one carrying the disputed status, one carrying only the loss stamp.
  // Each has moved in 2026 while its dispute opened in 2025, which is the shape the drive found.
  const disputedOrder = await makeOrder({
    refundStatus: "disputed",
    lastEventAt: date("2026-12-01T00:00:00Z"),
    stateVersion: 7,
  });
  const disputedRow = await makeDispute({
    orderId: { $oid: disputedOrder },
    openedAt: date("2025-11-02T00:00:00Z"),
    providerAmountMinor: 15000,
  });

  const lostOrder = await makeOrder({
    refundStatus: null,
    chargebackLostAt: date("2026-11-15T00:00:00Z"),
    lastEventAt: date("2026-11-15T00:00:00Z"),
    stateVersion: 3,
  });
  const lostRow = await makeDispute({
    orderId: { $oid: lostOrder },
    openedAt: date("2025-11-20T00:00:00Z"),
    providerAmountMinor: null,
  });

  // The declined population: the dispute row exists and the order records no dispute at all, so
  // an opening there would put a fact on the log the columns deny.
  const silentOrder = await makeOrder({
    refundStatus: "manual",
    lastEventAt: date("2026-10-05T00:00:00Z"),
    stateVersion: 2,
  });
  await makeDispute({
    orderId: { $oid: silentOrder },
    openedAt: date("2025-12-01T00:00:00Z"),
  });

  const before = {
    disputed: await orderRow(disputedOrder),
    lost: await orderRow(lostOrder),
    silent: await orderRow(silentOrder),
  };

  const run = runBackfill(["--apply"]);
  expect(`${run.status}`).toBe("2");
  expect(run.stdout).toContain("plan: 2 to write");
  expect(run.stdout).toContain("order shows no dispute");
  expect(run.stdout).toContain("second plan: 0 to write");

  // The events, keyed and dated from the dispute rather than from the run.
  const disputedOpenings = await openingsFor(disputedOrder);
  expect(disputedOpenings).toHaveLength(1);
  expect(disputedOpenings[0].idempotencyKey).toBe(
    `chargeback_opened:${disputedOrder}:dispute:${disputedRow}`,
  );
  expect(new Date(disputedOpenings[0].at).toISOString()).toBe("2025-11-02T00:00:00.000Z");
  expect(disputedOpenings[0].data).toMatchObject({ disputeId: disputedRow, amountMinor: 15000 });

  const lostOpenings = await openingsFor(lostOrder);
  expect(lostOpenings).toHaveLength(1);
  expect(lostOpenings[0].idempotencyKey).toBe(`chargeback_opened:${lostOrder}:dispute:${lostRow}`);
  expect(new Date(lostOpenings[0].at).toISOString()).toBe("2025-11-20T00:00:00.000Z");
  // The provider gave no amount, and absent stays absent rather than becoming zero.
  expect(lostOpenings[0].data).not.toHaveProperty("amountMinor");

  // The clock: the 2025 event does not move a 2026 stamp backwards, and the version moves as it
  // does on any other append.
  const after = {
    disputed: await orderRow(disputedOrder),
    lost: await orderRow(lostOrder),
    silent: await orderRow(silentOrder),
  };
  expect(new Date(after.disputed.lastEventAt).toISOString()).toBe("2026-12-01T00:00:00.000Z");
  expect(after.disputed.stateVersion).toBe(before.disputed.stateVersion + 1);
  expect(new Date(after.lost.lastEventAt).toISOString()).toBe("2026-11-15T00:00:00.000Z");
  expect(after.lost.stateVersion).toBe(before.lost.stateVersion + 1);

  // The projection, which is the third thing the header promises and the only one a screen reads:
  // chargeback_opened folds moneyState to "disputed" on the order row, so a repaired order's money
  // axis changes for the buyer. Both repaired rows carry it; the declined row's does not move.
  expect(after.disputed.stateProjection?.moneyState).toBe("disputed");
  expect(after.lost.stateProjection?.moneyState).toBe("disputed");
  expect(before.disputed.stateProjection?.moneyState ?? null).toBeNull();
  expect(after.silent.stateProjection?.moneyState ?? null).toBeNull();

  // The declined row: nothing written, and its columns where they were.
  expect(await openingsFor(silentOrder)).toHaveLength(0);
  expect(after.silent.refundStatus).toBe("manual");
  expect(after.silent.stateVersion).toBe(before.silent.stateVersion);
  expect(new Date(after.silent.lastEventAt).toISOString()).toBe("2026-10-05T00:00:00.000Z");

  // A second run finds nothing to write: the key is unique and the store now holds it.
  const again = runBackfill(["--apply"]);
  expect(again.stdout).toContain("plan: 0 to write");
  expect(await openingsFor(disputedOrder)).toHaveLength(1);
  expect(await openingsFor(lostOrder)).toHaveLength(1);
});
