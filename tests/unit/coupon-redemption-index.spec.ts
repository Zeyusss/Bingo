// The coupon redemption key is built by the service that serves on it, so these cases drive the
// real module against a fake client and pin the three things a deploy depends on: the order of
// the steps, the read-back that refuses, and what the collapse does to a row before deleting it.
//
// What a fake cannot show is whether the server refuses a duplicate - that is
// tests/integration/coupon-redemption-index-live.spec.ts, against a real replica set. What it can
// show is that this code never deletes a row it has not archived, never reports a create it did
// not read back, and never serves on an index of the wrong shape.
import {
  COUPON_REDEMPTION_ARCHIVE,
  COUPON_REDEMPTION_INDEX,
  collapseDuplicateRedemptionKeys,
  ensureCouponRedemptionIndex,
  isOneUsePerKey,
} from "../../apps/order-service/src/utils/coupon-redemption-index";

const KEY = "o:64b000000000000000000001|u:64b000000000000000000002|c:64b000000000000000000003";
const OLDEST = "64b0000000000000000000aa";
const NEWER = "64b0000000000000000000bb";

const builtIndex = (over: Record<string, unknown> = {}) => ({
  v: 2,
  key: { dedupeKey: 1 },
  name: COUPON_REDEMPTION_INDEX,
  unique: true,
  partialFilterExpression: { dedupeKey: { $gt: "" } },
  ...over,
});

type Plan = {
  /** What listIndexes answers, per call: the collection before the build and after it. */
  indexes: (call: number) => any[];
  /** The aggregate reply, as the server sends it: ids are ObjectIds. */
  groups?: Array<{ _id: string; n: number; ids: any[] }>;
  rows?: Array<Record<string, unknown>>;
  /** The createIndexes behaviour, per attempt. Defaults to answering ok. */
  create?: (command: any, call: number) => any;
  archive?: (command: any, call: number) => any;
  listThrows?: Error;
};

const client = (plan: Plan) => {
  const order: string[] = [];
  const commands: any[] = [];
  let listCalls = 0;
  let createCalls = 0;
  let archiveCalls = 0;

  const prisma: any = {
    $runCommandRaw: jest.fn(async (command: any) => {
      commands.push(command);
      if (command.listIndexes) {
        listCalls += 1;
        order.push("listIndexes");
        if (plan.listThrows) throw plan.listThrows;
        return { cursor: { firstBatch: plan.indexes(listCalls) } };
      }
      if (command.aggregate) {
        order.push("aggregate");
        return { cursor: { firstBatch: plan.groups ?? [] } };
      }
      if (command.createIndexes) {
        createCalls += 1;
        order.push(`createIndexes:${createCalls}`);
        return plan.create ? plan.create(command, createCalls) : { ok: 1, numIndexesAfter: 2 };
      }
      if (command.insert) {
        archiveCalls += 1;
        order.push(`insert:${archiveCalls}`);
        return plan.archive ? plan.archive(command, archiveCalls) : { ok: 1, n: 1 };
      }
      throw new Error(`unexpected command ${JSON.stringify(command)}`);
    }),
    coupon_redemptions: {
      findMany: jest.fn(async () => {
        order.push("findMany");
        return plan.rows ?? [];
      }),
      deleteMany: jest.fn(async ({ where }: any) => {
        order.push(`delete:${where.id}`);
        // A delete answers with the rows it removed, and a row another instance already took
        // answers 0. The fake models that rather than answering 1 for anything asked.
        const present = (plan.rows ?? []).some((row) => String(row.id) === String(where.id));
        return { count: present ? 1 : 0 };
      }),
    },
  };

  return { prisma, order, commands };
};

const duplicateGroup = () => ({
  _id: KEY,
  n: 2,
  ids: [{ $oid: OLDEST }, { $oid: NEWER }],
});

const archivedRow = (id: string) => ({
  id,
  couponId: "64b000000000000000000003",
  userId: "64b000000000000000000002",
  orderId: "64b000000000000000000001",
  dedupeKey: KEY,
  createdAt: new Date("2026-01-02T00:00:00.000Z"),
});

const logger = () => ({ info: jest.fn(), warning: jest.fn() });

describe("the coupon redemption key, built at boot (row 698)", () => {
  it("does no work at all on a collection that already carries it", async () => {
    const { prisma, order } = client({ indexes: () => [builtIndex()] });

    const result = await ensureCouponRedemptionIndex(prisma);

    expect(result).toEqual({ state: "present", name: COUPON_REDEMPTION_INDEX, groups: 0, removed: 0 });
    // The whole point of an idempotent step: the second deploy writes nothing.
    expect(order).toEqual(["listIndexes"]);
  });

  it("matches the key by shape, not by the name whoever built it gave it", async () => {
    const { prisma } = client({ indexes: () => [builtIndex({ name: "dedupeKey_1" })] });

    await expect(ensureCouponRedemptionIndex(prisma)).resolves.toMatchObject({
      state: "present",
      name: "dedupeKey_1",
    });
  });

  it("builds the key on a collection with nothing to clean up, and reads it back", async () => {
    const { prisma, order, commands } = client({
      indexes: (call) => (call === 1 ? [{ v: 2, key: { _id: 1 }, name: "_id_" }] : [builtIndex()]),
    });

    const result = await ensureCouponRedemptionIndex(prisma);

    expect(result).toEqual({ state: "created", name: COUPON_REDEMPTION_INDEX, groups: 0, removed: 0 });
    expect(order).toEqual(["listIndexes", "aggregate", "createIndexes:1", "listIndexes"]);
    // The exact command, because the predicate is the part that took the row two days to settle:
    // `$gt: ""` is the same set of rows as `$type: "string"` and the one Prisma can read back.
    expect(commands.find((command) => command.createIndexes)).toEqual({
      createIndexes: "coupon_redemptions",
      indexes: [
        {
          key: { dedupeKey: 1 },
          name: COUPON_REDEMPTION_INDEX,
          unique: true,
          partialFilterExpression: { dedupeKey: { $gt: "" } },
        },
      ],
    });
  });

  it("archives the row it removes before it removes it, and only then builds", async () => {
    const { prisma, order, commands } = client({
      indexes: (call) => (call === 1 ? [] : [builtIndex()]),
      groups: [duplicateGroup()],
      rows: [archivedRow(NEWER)],
    });

    const result = await ensureCouponRedemptionIndex(prisma);

    // The order is the argument: nothing is deleted before its record exists, and the index is
    // not built over rows that are still duplicated.
    expect(order).toEqual([
      "listIndexes",
      "aggregate",
      "findMany",
      `insert:1`,
      `delete:${NEWER}`,
      "createIndexes:1",
      "listIndexes",
    ]);
    expect(result).toMatchObject({ state: "created", groups: 1, removed: 1 });

    const archived = commands.find((command) => command.insert)?.documents?.[0];
    expect(archived).toMatchObject({
      _id: { $oid: NEWER },
      // The row the group keeps, so the record says which use survived as well as which went.
      keptId: { $oid: OLDEST },
      couponId: { $oid: "64b000000000000000000003" },
      orderId: { $oid: "64b000000000000000000001" },
      dedupeKey: KEY,
      createdAt: { $date: "2026-01-02T00:00:00.000Z" },
      removedBy: COUPON_REDEMPTION_INDEX,
    });
    // A date, not a string: the record is insertable back as it is.
    expect(archived.removedAt).toEqual({ $date: expect.any(String) });
  });

  it("keeps the oldest row of a group, which is the first the database sorted", async () => {
    // The aggregate sorts before it groups, so the order the ids arrive in is the server's
    // ordering, not this process's. The first one stays.
    const { prisma } = client({
      indexes: (call) => (call === 1 ? [] : [builtIndex()]),
      groups: [duplicateGroup()],
      rows: [archivedRow(NEWER)],
    });

    await ensureCouponRedemptionIndex(prisma);

    expect(prisma.coupon_redemptions.deleteMany).toHaveBeenCalledTimes(1);
    expect(prisma.coupon_redemptions.deleteMany).toHaveBeenCalledWith({ where: { id: NEWER } });
  });

  it("deletes nothing when the archive refuses the record", async () => {
    const { prisma, order } = client({
      indexes: () => [],
      groups: [duplicateGroup()],
      rows: [archivedRow(NEWER)],
      archive: () => ({ ok: 1, writeErrors: [{ index: 0, code: 121, errmsg: "Document failed validation" }] }),
    });

    await expect(ensureCouponRedemptionIndex(prisma)).rejects.toThrow(/was not removed/);

    expect(order).not.toContain(`delete:${NEWER}`);
    expect(order.some((step) => step.startsWith("createIndexes"))).toBe(false);
  });

  it("carries on when the row was already archived by an attempt that died before the delete", async () => {
    const { prisma, order } = client({
      indexes: (call) => (call === 1 ? [] : [builtIndex()]),
      groups: [duplicateGroup()],
      rows: [archivedRow(NEWER)],
      archive: () => ({ ok: 1, n: 0, writeErrors: [{ index: 0, code: 11000, errmsg: "E11000 duplicate key" }] }),
    });

    await expect(ensureCouponRedemptionIndex(prisma)).resolves.toMatchObject({ state: "created" });
    expect(order).toContain(`delete:${NEWER}`);
  });

  it("refuses to guess which row to remove when an id cannot be read", async () => {
    const { prisma } = client({
      indexes: () => [],
      groups: [{ _id: KEY, n: 2, ids: [{ $oid: OLDEST }, {}] }],
    });

    await expect(ensureCouponRedemptionIndex(prisma)).rejects.toThrow(/cannot read an ObjectId/);
    expect(prisma.coupon_redemptions.deleteMany).not.toHaveBeenCalled();
  });

  it("refuses to serve when the create answers ok and the key is not on the collection", async () => {
    // The reply is not evidence. This is the shape a create that silently did nothing leaves,
    // and a deploy log that said "built" over it is how the guard is believed to be there.
    const { prisma } = client({ indexes: () => [{ v: 2, key: { _id: 1 }, name: "_id_" }] });

    await expect(ensureCouponRedemptionIndex(prisma)).rejects.toThrow(/is not on coupon_redemptions/);
  });

  it("refuses to serve when what it finds is not unique", async () => {
    const { prisma } = client({
      indexes: (call) =>
        call === 1 ? [] : [builtIndex({ unique: false })],
    });

    await expect(ensureCouponRedemptionIndex(prisma)).rejects.toThrow(/is not a unique partial key/);
  });

  it("refuses to serve when an index of its own name is a different key", async () => {
    // Only reachable if someone hand-built an index under this name. It is not the guard this
    // service asserts, and guessing that it is would be the whole bug wearing a passing check.
    const { prisma, order } = client({
      indexes: () => [builtIndex({ partialFilterExpression: { dedupeKey: { $exists: true } } })],
    });

    await expect(ensureCouponRedemptionIndex(prisma)).rejects.toThrow(/carries an index named/);
    expect(order).toEqual(["listIndexes"]);
  });

  it("collapses again when a live writer lands a duplicate between the cleanup and the build", async () => {
    // The rolling deploy: the previous instance is still completing orders while this one boots.
    const { prisma } = client({
      indexes: (call) => (call === 1 ? [] : [builtIndex()]),
      groups: [duplicateGroup()],
      rows: [archivedRow(NEWER)],
      create: (_command, call) => {
        if (call === 1) {
          throw new Error(
            "Raw query failed. Code: `unknown`. Message: `Kind: Command failed: Error code 11000 (DuplicateKey): Index build failed ... E11000 duplicate key error ... index: coupon_redemptions_one_use_per_key`",
          );
        }
        return { ok: 1 };
      },
    });

    const result = await ensureCouponRedemptionIndex(prisma);

    expect(result.state).toBe("created");
    expect(prisma.$runCommandRaw.mock.calls.filter(([command]) => command.aggregate)).toHaveLength(2);
    expect(prisma.$runCommandRaw.mock.calls.filter(([command]) => command.createIndexes)).toHaveLength(2);
  });

  it("refuses after the last attempt when duplicates keep landing", async () => {
    const { prisma } = client({
      indexes: () => [],
      groups: [duplicateGroup()],
      rows: [archivedRow(NEWER)],
      create: () => {
        throw new Error("Error code 11000 (DuplicateKey): E11000 duplicate key error");
      },
    });

    await expect(ensureCouponRedemptionIndex(prisma)).rejects.toThrow(/on every one of 3 attempts/);
    expect(prisma.$runCommandRaw.mock.calls.filter(([command]) => command.createIndexes)).toHaveLength(3);
  });

  it("treats a collection nothing has written as empty rather than as a failure", async () => {
    // A fresh database: the collection does not exist until the create makes it. `ns does not
    // exist` is the empty answer here, not a broken connection.
    let lists = 0;
    const prisma: any = {
      $runCommandRaw: jest.fn(async (command: any) => {
        if (command.listIndexes) {
          lists += 1;
          if (lists === 1) throw new Error("Raw query failed. Code: `unknown`. Message: `ns does not exist`");
          return { cursor: { firstBatch: [builtIndex()] } };
        }
        if (command.aggregate) return { cursor: { firstBatch: [] } };
        if (command.createIndexes) return { ok: 1 };
        throw new Error(`unexpected ${JSON.stringify(command)}`);
      }),
      coupon_redemptions: { findMany: jest.fn(), deleteMany: jest.fn() },
    };

    await expect(ensureCouponRedemptionIndex(prisma)).resolves.toMatchObject({ state: "created" });
  });

  it("refuses when the collection cannot be read at all, and names the shape it cannot read", async () => {
    const { prisma } = client({
      indexes: () => [],
      listThrows: new Error("Raw query failed. Code: `unknown`. Message: `Kind: Command failed: Unknown tagged value`"),
    });

    const failure = await ensureCouponRedemptionIndex(prisma).catch((error: any) => error);

    expect(failure.message).toMatch(/cannot be listed/);
    expect(failure.message).toMatch(/Unknown tagged value/);
    expect(failure.message).toMatch(/dropIndex/);
  });
});

describe("the collapse on its own", () => {
  it("answers an empty collection without writing", async () => {
    const { prisma, order } = client({ indexes: () => [] });

    await expect(collapseDuplicateRedemptionKeys(prisma)).resolves.toEqual({ groups: 0, removed: 0 });
    expect(order).toEqual(["aggregate"]);
  });

  it("counts a row another instance removed first as removed by nobody", async () => {
    // The aggregate saw it, the read did not: the other instance archived and deleted it. This
    // run must not invent a delete of a row it never held.
    const { prisma, order } = client({ indexes: () => [], groups: [duplicateGroup()], rows: [] });

    const result = await collapseDuplicateRedemptionKeys(prisma);

    expect(result).toEqual({ groups: 1, removed: 0 });
    expect(order).toEqual(["aggregate", "findMany", `delete:${NEWER}`]);
  });

  it("names each key it collapsed, so the deploy log says what changed", async () => {
    const log = logger();
    const { prisma } = client({ indexes: () => [], groups: [duplicateGroup()], rows: [archivedRow(NEWER)] });

    await collapseDuplicateRedemptionKeys(prisma, log);

    expect(log.info).toHaveBeenCalledWith(
      expect.stringContaining(`key ${KEY} was held by 2 rows; kept ${OLDEST} and removed ${NEWER}`),
    );
    expect(log.info).toHaveBeenCalledWith(expect.stringContaining(COUPON_REDEMPTION_ARCHIVE));
  });
});

describe("the shape the boot accepts", () => {
  it("is the unique partial key on dedupeKey", () => {
    expect(isOneUsePerKey(builtIndex())).toBe(true);
    // Direction is not the column.
    expect(isOneUsePerKey(builtIndex({ key: { dedupeKey: -1 } }))).toBe(true);
  });

  it("is not a unique key that covers every row, nor one that skips documents", () => {
    expect(isOneUsePerKey(builtIndex({ partialFilterExpression: undefined }))).toBe(false);
    expect(isOneUsePerKey(builtIndex({ sparse: true }))).toBe(false);
    expect(isOneUsePerKey(builtIndex({ unique: false }))).toBe(false);
    expect(isOneUsePerKey(builtIndex({ key: { dedupeKey: 1, orderId: 1 } }))).toBe(false);
    expect(isOneUsePerKey(builtIndex({ key: { orderId: 1, userId: 1 } }))).toBe(false);
    // The filter has to be this one: `$exists` counts an explicit null as a key.
    expect(isOneUsePerKey(builtIndex({ partialFilterExpression: { dedupeKey: { $exists: true } } }))).toBe(false);
    expect(isOneUsePerKey(builtIndex({ partialFilterExpression: { dedupeKey: { $type: "string" } } }))).toBe(false);
  });
});
