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
  duplicateRedemptionKeys,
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
  /**
   * Raw rows the aggregate runs over. When a case sets this, the fake works the reply out by
   * running the pipeline the module sent instead of being handed the answer.
   */
  collection?: Array<Record<string, any>>;
  /** The coupon row the counter step reads, per call. Absent means the coupon no longer exists. */
  coupons?: any[];
  coupon?: any;
  /** How many rows the coupon has now, per call. */
  rowCounts?: number[];
  rowCount?: number;
  /** The updateMany answer, per call. Defaults to one row written. */
  update?: (args: any, call: number) => any;
};

const norm = (value: any): any => {
  if (value instanceof Date) return value.getTime();
  if (value && typeof value === "object" && typeof value.$oid === "string") return value.$oid;
  return value;
};

/**
 * Answer the aggregate by running the pipeline the module actually sent over in-memory rows.
 *
 * A fake that hands back a ready-made group cannot tell "keep the oldest" from "keep the newest":
 * both are handed the same ids in the same order. That choice is the one thing in this carrier that
 * decides which row a deletion the service cannot undo keeps, so it is worked out from the pipeline
 * instead of asserted against a fixed answer. Only the stages this module uses are understood, and
 * anything else throws: a pipeline the fake does not model cannot pass quietly.
 */
const runPipeline = (rows: Array<Record<string, any>>, pipeline: any[]): any[] => {
  let out = rows.map((row) => ({ ...row }));
  for (const stage of pipeline) {
    const [name] = Object.keys(stage);
    if (name === "$match") {
      const wanted = stage.$match as Record<string, any>;
      out = out.filter((row) =>
        Object.entries(wanted).every(([field, cond]) =>
          cond && typeof cond === "object" && "$gt" in cond
            ? norm(row[field]) !== undefined && norm(row[field]) > cond.$gt
            : norm(row[field]) === norm(cond),
        ),
      );
    } else if (name === "$sort") {
      const spec = Object.entries(stage.$sort) as Array<[string, number]>;
      out = [...out].sort((left, right) => {
        for (const [field, direction] of spec) {
          const a = norm(left[field]);
          const b = norm(right[field]);
          const compared =
            typeof a === "number" && typeof b === "number" ? a - b : String(a).localeCompare(String(b));
          if (compared !== 0) return compared * direction;
        }
        return 0;
      });
    } else if (name === "$group") {
      const field = String(stage.$group._id).replace("$", "");
      const grouped = new Map<string, Array<Record<string, any>>>();
      for (const row of out) {
        const key = String(norm(row[field]));
        grouped.set(key, [...(grouped.get(key) ?? []), row]);
      }
      out = [...grouped.entries()].map(([key, members]) => ({
        _id: key,
        n: members.length,
        ids: members.map((member) => member._id),
      }));
    } else {
      throw new Error(`this fake does not model the ${name} stage, so it cannot answer for it`);
    }
  }
  return out;
};

/**
 * The raw commands the module sent, in order. `mock.calls` is a list of argument tuples, and its
 * first element is the command; destructuring it inline is a binding element TypeScript cannot type
 * on an untyped mock, which is why it lives here once.
 */
const rawCommands = (prisma: any): any[] => prisma.$runCommandRaw.mock.calls.map((call: [any]) => call[0]);

const client = (plan: Plan) => {
  const order: string[] = [];
  const commands: any[] = [];
  let listCalls = 0;
  let createCalls = 0;
  let archiveCalls = 0;
  let couponCalls = 0;
  let countCalls = 0;
  let updateCalls = 0;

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
        return {
          cursor: {
            firstBatch: plan.collection ? runPipeline(plan.collection, command.pipeline) : (plan.groups ?? []),
          },
        };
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
      count: jest.fn(async () => {
        countCalls += 1;
        const answers = plan.rowCounts ?? [plan.rowCount ?? 0];
        return answers[Math.min(countCalls - 1, answers.length - 1)];
      }),
    },
    discount_codes: {
      findUnique: jest.fn(async () => {
        couponCalls += 1;
        const answers = plan.coupons ?? [plan.coupon ?? null];
        return answers[Math.min(couponCalls - 1, answers.length - 1)];
      }),
      updateMany: jest.fn(async (args: any) => {
        updateCalls += 1;
        return plan.update ? plan.update(args, updateCalls) : { count: 1 };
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

  it("deletes the rows of a canned group and no others", async () => {
    // This case answers the aggregate with a fixed group on purpose: it is about the delete, not
    // about which row survives. Which rows a group holds is worked out from the pipeline in
    // "which row survives a collapse" below, because a canned reply cannot tell oldest from
    // newest and this one used to be read as if it could.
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
    expect(rawCommands(prisma).filter((command) => command.aggregate)).toHaveLength(2);
    expect(rawCommands(prisma).filter((command) => command.createIndexes)).toHaveLength(2);
  });

  it("collapses again when the duplicate arrives as a bare code and no words", async () => {
    // The driver answering `{ code: 11000 }` and nothing else: no message, so the message arm
    // has nothing to match. The predicate this module used to carry was a regex over the
    // message, and this shape threw out of the build on the first attempt, stopping a deploy on
    // a duplicate it was about to collapse. The code arm is the only thing that tells the two
    // apart, and this is the case that exercises it through the build rather than at the
    // predicate.
    const { prisma } = client({
      indexes: (call) => (call === 1 ? [] : [builtIndex()]),
      groups: [duplicateGroup()],
      rows: [archivedRow(NEWER)],
      create: (_command, call) => {
        if (call === 1) throw { code: 11000 };
        return { ok: 1 };
      },
    });

    const result = await ensureCouponRedemptionIndex(prisma);

    expect(result.state).toBe("created");
    expect(rawCommands(prisma).filter((command) => command.aggregate)).toHaveLength(2);
    expect(rawCommands(prisma).filter((command) => command.createIndexes)).toHaveLength(2);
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
    expect(rawCommands(prisma).filter((command) => command.createIndexes)).toHaveLength(3);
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

  it("lowers the coupon's counter to the rows that are left, in the same pass", async () => {
    // usedCount is a row count, and the refusal reads it: a counter left high keeps refusing a
    // legitimate buyer until the hourly reconcile gets to that coupon. Removing rows without
    // moving the counter is the bug this case exists for.
    const log = logger();
    const { prisma } = client({
      indexes: () => [],
      groups: [duplicateGroup()],
      rows: [archivedRow(NEWER)],
      coupon: { usedCount: 5, discountCode: "EID25" },
      rowCount: 4,
    });

    await collapseDuplicateRedemptionKeys(prisma, log);

    expect(prisma.discount_codes.updateMany).toHaveBeenCalledWith({
      where: { id: "64b000000000000000000003", usedCount: 5 },
      data: { usedCount: 4 },
    });
    expect(log.warning).toHaveBeenCalledWith(
      expect.stringContaining("stored usedCount 5, rows now 4: set to 4"),
    );
  });

  it("never raises a counter, even when the rows outnumber it", async () => {
    // Raising is the direction that gives a discount away, so this pass only lowers. A counter
    // below its rows is the reconcile's to fix, and it says so instead of writing.
    const log = logger();
    const { prisma } = client({
      indexes: () => [],
      groups: [duplicateGroup()],
      rows: [archivedRow(NEWER)],
      coupon: { usedCount: 3, discountCode: "EID25" },
      rowCount: 5,
    });

    await collapseDuplicateRedemptionKeys(prisma, log);

    expect(prisma.discount_codes.updateMany).not.toHaveBeenCalled();
    expect(log.warning).toHaveBeenCalledWith(expect.stringContaining("counts 5 rows but stores usedCount 3"));
  });

  it("leaves a coupon with no counter alone rather than inventing one", async () => {
    const log = logger();
    const { prisma } = client({
      indexes: () => [],
      groups: [duplicateGroup()],
      rows: [archivedRow(NEWER)],
      coupon: { usedCount: null, discountCode: "EID25" },
      rowCount: 4,
    });

    await collapseDuplicateRedemptionKeys(prisma, log);

    expect(prisma.discount_codes.updateMany).not.toHaveBeenCalled();
    expect(log.warning).toHaveBeenCalledWith(expect.stringContaining("has no usedCount"));
  });

  it("reads a counter that moved under it again, and lowers the value that is there now", async () => {
    // The write is conditional on the value it read, so a writer that took a use between the read
    // and the write makes it match nothing. Retrying the read is the difference between correcting
    // the counter and leaving it wrong for an hour.
    const { prisma } = client({
      indexes: () => [],
      groups: [duplicateGroup()],
      rows: [archivedRow(NEWER)],
      coupons: [
        { usedCount: 5, discountCode: "EID25" },
        { usedCount: 4, discountCode: "EID25" },
      ],
      rowCounts: [4, 3],
      update: (_args, call) => ({ count: call === 1 ? 0 : 1 }),
    });

    await collapseDuplicateRedemptionKeys(prisma);

    expect(prisma.discount_codes.findUnique).toHaveBeenCalledTimes(2);
    expect(prisma.discount_codes.updateMany).toHaveBeenLastCalledWith({
      where: { id: "64b000000000000000000003", usedCount: 4 },
      data: { usedCount: 3 },
    });
  });

  it("names the buyer allowance rows it cannot correct, instead of correcting them", async () => {
    // coupon_user_usage.count is capped by the conditional increment at admission, not counted
    // from rows, so lowering it by the rows removed could hand back a use the buyer never had.
    // Saying which rows are stuck is the whole of what this pass can do about them.
    const log = logger();
    const { prisma } = client({
      indexes: () => [],
      groups: [duplicateGroup()],
      rows: [archivedRow(NEWER)],
      coupon: { usedCount: 5, discountCode: "EID25" },
      rowCount: 4,
    });

    await collapseDuplicateRedemptionKeys(prisma, log);

    expect(log.warning).toHaveBeenCalledWith(
      expect.stringContaining("coupon 64b000000000000000000003 / buyer 64b000000000000000000002"),
    );
    expect(prisma).not.toHaveProperty("coupon_user_usage");
  });
});

describe("which row survives a collapse", () => {
  const row = (id: string, at: string, over: Record<string, unknown> = {}) => ({
    _id: { $oid: id },
    dedupeKey: KEY,
    couponId: { $oid: "64b000000000000000000003" },
    userId: { $oid: "64b000000000000000000002" },
    createdAt: new Date(at),
    ...over,
  });

  it("keeps the oldest row, asserted by id, so keeping the newest cannot pass", async () => {
    // Three rows, distinct createdAt, answered through the pipeline the module sent: reverse the
    // sort and a different row survives, which reds this. Nothing else pins that choice, and the
    // choice decides which row a deletion the service cannot undo keeps.
    const first = "64b0000000000000000000a1";
    const second = "64b0000000000000000000a2";
    const third = "64b0000000000000000000a3";
    const { prisma } = client({
      indexes: () => [],
      collection: [
        row(third, "2026-03-03T00:00:00.000Z"),
        row(first, "2026-03-01T00:00:00.000Z"),
        row(second, "2026-03-02T00:00:00.000Z"),
      ],
    });

    await expect(duplicateRedemptionKeys(prisma)).resolves.toEqual([
      { key: KEY, keepId: first, removeIds: [second, third] },
    ]);
  });

  it("breaks a tie on createdAt by the ObjectId, which is write order", async () => {
    // The undo of a cancellation re-creates the row with its original timestamp, so two rows
    // claiming the same millisecond is a state this repo produces. The tie-break is stated in
    // the module; this is what pins it.
    const written = "64b0000000000000000000b1";
    const later = "64b0000000000000000000b2";
    const { prisma } = client({
      indexes: () => [],
      collection: [
        row(later, "2026-03-01T00:00:00.000Z"),
        row(written, "2026-03-01T00:00:00.000Z"),
      ],
    });

    await expect(duplicateRedemptionKeys(prisma)).resolves.toEqual([
      { key: KEY, keepId: written, removeIds: [later] },
    ]);
  });

  it("groups by the key, not by the coupon or the buyer, so two real uses both survive", async () => {
    // Grouping by couponId would collapse every redemption of one coupon into a single row, and
    // grouping by userId would do the same one level up: real, distinct uses, archived and
    // deleted. The fixture gives two different keys the same coupon and the same buyer, so
    // either of those groupings answers with one group and reds this.
    const firstA = "64b0000000000000000000d1";
    const secondA = "64b0000000000000000000d2";
    const firstB = "64b0000000000000000000d3";
    const otherKey = "o:64b0000000000000000000f1|u:64b000000000000000000002|c:64b000000000000000000003";
    const { prisma } = client({
      indexes: () => [],
      collection: [
        row(firstA, "2026-04-01T00:00:00.000Z"),
        row(secondA, "2026-04-02T00:00:00.000Z"),
        row(firstB, "2026-04-03T00:00:00.000Z", { dedupeKey: otherKey }),
      ],
    });

    await expect(duplicateRedemptionKeys(prisma)).resolves.toEqual([
      { key: KEY, keepId: firstA, removeIds: [secondA] },
    ]);
  });

  it("asks the database for the same rows the key covers", async () => {
    // The collapse and the index must agree on which rows they are about: a predicate that is
    // wider here would delete a row the key never counted, and a narrower one would leave a
    // duplicate for the build to trip on.
    const { prisma, commands } = client({ indexes: () => [], collection: [] });

    await duplicateRedemptionKeys(prisma);

    expect(commands.find((command) => command.aggregate).pipeline[0]).toEqual({
      $match: { dedupeKey: { $gt: "" } },
    });
  });

  it("leaves rows with no key out of it, because the key does not cover them", async () => {
    const { prisma } = client({
      indexes: () => [],
      collection: [row("64b0000000000000000000c1", "2026-03-01T00:00:00.000Z", { dedupeKey: "" }),
        row("64b0000000000000000000c2", "2026-03-02T00:00:00.000Z", { dedupeKey: "" })],
    });

    await expect(duplicateRedemptionKeys(prisma)).resolves.toEqual([]);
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
