// Row 1333. The one-off pass that fills the settled marker on refunds that moved before the
// column existed.
//
// The row's non-negotiable: this must never move money, and it must never restate a row a
// writer has already priced. So the cases below are about the four things that keep it
// narrow - it writes only the marker, only on a row whose status already says the refund
// settled, only when the marker is absent or zero, and only under a guard that refuses if
// the row moved while the pass ran - and about the figure it writes being the repo's own
// rule for such a row rather than a new one.
//
// What it must not do is as load-bearing as what it does: a queued row is the refund-owed
// pass's, a base is the decision's, and a stamp is only written when the refund's own ledger
// row proves when it moved, because the stamp is what decides whether a hand refund can be
// priced at all. A stamp from any other movement on the order lands later than the refund
// did and turns a payable row into "unprovable", so the lookup is asserted, not just the
// plan.
//
// The last group drives `main` against a fake client rather than the plan alone: a plan
// nobody calls is a plan, and the write path is where "report only" and "writes once under
// the guard" actually live.
const {
  planFor,
  writeWhere,
  applyFromArgv,
  markerMissing,
  refundMovementLookup,
  STAMP_ENTRY_TYPES,
  QUEUED,
  main,
  runCli,
} = require("../../scripts/backfill-refund-settled.js");

import { spawnSync } from "node:child_process";
import path from "node:path";

const order = (over: any = {}) => ({
  id: "order-1",
  refundStatus: "refunded",
  refundedMinor: 300_00,
  refundSettledMinor: null,
  refundSettledAt: null,
  // Every live row Prisma hands back carries it, and the read filters on it.
  isDeleted: false,
  ...over,
});

const at = new Date("2026-12-05T10:00:00.000Z");

// The read's own clause, applied to a row.
//
// A fake that answers `findMany` with whatever rows it was handed exercises no filter, and
// that is how three mutations of `rowsWhere()` - dropping `refundedMinor: { gt: 0 }`,
// dropping `isDeleted: false`, and changing the `refunded` literal - survived this whole
// file. This one applies the clause to the rows, so a row the read should not return changes
// what the pass counts, and it throws on a clause it does not understand in full: a filter
// that changes shape has to fail here rather than pass because the fake stopped looking.
const matchesClause = (field: string, clause: any, row: any): boolean => {
  if (field === "OR" || field === "AND") {
    if (!Array.isArray(clause)) throw new Error(`the fake does not understand ${field}: ${JSON.stringify(clause)}`);
    const matched = clause.map((arm: any) => matchesWhere(arm, row));
    return field === "OR" ? matched.some(Boolean) : matched.every(Boolean);
  }
  const value = row[field];
  // The three arms of markerMissingWhere are three different rows, not three spellings of
  // one: an explicit null, a key that was never written, and the zero the old arithmetic
  // left. So `field: null` matches the explicit null and `{ isSet: false }` matches the
  // absent key, and a row carrying neither is what proves the second arm is filtering.
  if (clause === null) return value === null;
  if (typeof clause === "object") {
    // One operator per clause, and only the ones the pass uses. A clause carrying two - the
    // reviewer's `{ gt: 0, lt: 0 }` is a filter Prisma honours and that matches nothing -
    // used to apply whichever operator came first and pass. Refusing the shape is the point:
    // an operator the fake does not apply must not read as an operator it does.
    const operators = Object.keys(clause);
    if (operators.length !== 1) {
      throw new Error(
        `the fake applies exactly one operator per clause; ${field} carries ${operators.length}: ${JSON.stringify(clause)}`
      );
    }
    const [operator] = operators;
    if (operator === "gt") return typeof value === "number" && value > clause.gt;
    if (operator === "isSet") return clause.isSet ? value !== undefined : value === undefined;
    throw new Error(`the fake does not understand the operator ${operator} on ${field}: ${JSON.stringify(clause)}`);
  }
  if (typeof clause === "string" || typeof clause === "number" || typeof clause === "boolean") return value === clause;
  throw new Error(`the fake does not understand the clause on ${field}: ${JSON.stringify(clause)}`);
};

// A row whose marker key was never written. `order()` always sets it and `over` can only
// replace a value, so without this the read's absent arm matches nothing the fake can build.
const orderWithoutMarker = (over: any = {}) => {
  const row: any = order(over);
  delete row.refundSettledMinor;
  return row;
};

const matchesWhere = (where: any, row: any): boolean =>
  Object.entries(where).every(([field, clause]) => matchesClause(field, clause, row));

// A client shaped like the two reads and the one write this pass makes. `findMany` answers
// from `rows` through the where it was given; `updateMany` answers one matched row unless a
// case says otherwise.
const fakeClient = (
  rows: any[],
  movement: any = { createdAt: at },
  updateMany = jest.fn(async () => ({ count: 1 }))
) => ({
  orders: { findMany: jest.fn(async ({ where }: any) => rows.filter((row) => matchesWhere(where, row))), updateMany },
  ledger_entries: { findFirst: jest.fn(async () => movement) },
  $disconnect: jest.fn(async () => undefined),
});

const quiet = () => undefined;

describe("backfill-refund-settled: what it writes", () => {
  it("writes the committed total on a settled row whose marker is absent", () => {
    const plan = planFor(order(), at);
    expect(plan.write).toBe(true);
    expect(plan.refundSettledMinor).toBe(300_00);
    expect(plan.reason).toBe("settled_before_marker");
  });

  it("treats a zero marker as missing, because no movement produced that zero", () => {
    const plan = planFor(order({ refundSettledMinor: 0 }), at);
    expect(plan.write).toBe(true);
    expect(plan.refundSettledMinor).toBe(300_00);
    expect(markerMissing(0)).toBe(true);
    expect(markerMissing(null)).toBe(true);
    expect(markerMissing(undefined)).toBe(true);
    expect(markerMissing(1)).toBe(false);
  });

  it("carries the refund's own movement as the stamp", () => {
    expect(planFor(order(), at).refundSettledAt).toEqual(at);
  });

  it("writes nothing on a row with no refund movement of its own, and says why", () => {
    // The status column is not evidence that money moved: refundRecord(true) writes
    // "refunded" with the committed total from the refund job and the out-of-stock webhook,
    // and the webhook's full-refund promotion writes it, and none of them writes a `refund`
    // ledger row. The marker is what revenue subtracts and what the base readers treat as
    // money that moved, so a row this pass cannot prove is reported and left to the provider
    // pass rather than repaired here. Before this, the marker was set to the committed total
    // on such a row with no stamp beside it, which applied "absence of evidence is the honest
    // answer" to the stamp and not to the marker on the same row.
    const plan = planFor(order(), null);
    expect(plan.write).toBe(false);
    expect(plan.reason).toBe("no_refund_movement");
    expect(plan.refundSettledMinor).toBeUndefined();
  });

  it("still fills the marker on a row that already carries a stamp, because the stamp is the evidence", () => {
    const existing = new Date("2026-11-01T09:00:00.000Z");
    const plan = planFor(order({ refundSettledAt: existing }), null);
    expect(plan.write).toBe(true);
    expect(plan.reason).toBe("settled_before_marker_stamp_kept");
  });

  it("keeps a stamp the row already carries instead of restating it", () => {
    const existing = new Date("2026-11-01T09:00:00.000Z");
    const plan = planFor(order({ refundSettledAt: existing }), at);
    expect(plan.write).toBe(true);
    expect(plan.refundSettledMinor).toBe(300_00);
    // The marker is the blank this pass fills; the stamp is not.
    expect(plan.refundSettledAt).toBeNull();
    expect(plan.reason).toBe("settled_before_marker_stamp_kept");
  });
});

describe("backfill-refund-settled: what it refuses to touch", () => {
  it("never restates a row a writer has already priced", () => {
    const plan = planFor(order({ refundSettledMinor: 150_00 }), null);
    expect(plan.write).toBe(false);
    expect(plan.reason).toBe("already_marked");
  });

  it("leaves queued rows to the refund-owed pass", () => {
    for (const status of QUEUED) {
      const plan = planFor(order({ refundStatus: status }), null);
      expect(plan.write).toBe(false);
      expect(plan.reason).toBe("queued");
    }
  });

  it("leaves a row that is not settled at all, even with a marker missing", () => {
    for (const status of ["pending", "failed", "", null, undefined]) {
      const plan = planFor(order({ refundStatus: status }), null);
      expect(plan.write).toBe(false);
      expect(plan.reason).toBe("not_settled");
    }
  });

  it("writes nothing on a settled row with no committed money", () => {
    const plan = planFor(order({ refundedMinor: 0 }), null);
    expect(plan.write).toBe(false);
    expect(plan.reason).toBe("nothing_committed");
  });
});

describe("backfill-refund-settled: the stamp comes from the refund and nothing else", () => {
  it("asks the ledger only for the refund's own movement", () => {
    // This is the finding that stranded rows: without the entryType filter the lookup
    // answers with whichever movement was written last on the order.
    expect(refundMovementLookup("order-1")).toEqual({
      where: { orderId: "order-1", entryType: { in: ["refund"] } },
      orderBy: { createdAt: "desc" },
      select: { createdAt: true },
    });
    expect(STAMP_ENTRY_TYPES).toEqual(["refund"]);
  });

  it("runs that lookup for each row rather than the newest entry on the order", async () => {
    const client = fakeClient([order()], { createdAt: at });
    await main({ apply: false, prisma: client as any, log: quiet });
    expect(client.ledger_entries.findFirst).toHaveBeenCalledTimes(1);
    expect(client.ledger_entries.findFirst).toHaveBeenCalledWith(refundMovementLookup("order-1"));
  });

  it("writes nothing at all when the order has no refund movement of its own", async () => {
    const client = fakeClient([order()], null);
    const logged: string[] = [];
    const result = await main({ apply: true, prisma: client as any, log: (line: string) => logged.push(line) });
    expect(client.orders.updateMany).not.toHaveBeenCalled();
    expect(result).toEqual({ written: 0, skipped: 1, failed: 0 });
    // Named, not silent: the operator sees which row was left and why.
    expect(logged.some((line) => line.includes("skip order-1: no_refund_movement"))).toBe(true);
  });
});

describe("backfill-refund-settled: the guard the write runs under", () => {
  it("requires the row to still be the one that was read", () => {
    const where = writeWhere(order({ refundSettledMinor: 0 }));
    expect(where.id).toBe("order-1");
    expect(where.refundStatus).toBe("refunded");
    expect(where.refundedMinor).toBe(300_00);
    // A row soft-deleted between the read and the write is not written on.
    expect(where.isDeleted).toBe(false);
    // The marker must still be absent or zero, so a settle that landed mid-run is not
    // overwritten with a total taken before it.
    expect(where.AND[0].OR).toEqual([
      { refundSettledMinor: null },
      { refundSettledMinor: { isSet: false } },
      { refundSettledMinor: 0 },
    ]);
  });

  it("also refuses when a stamp appeared while the pass ran", () => {
    const plan = planFor(order(), at);
    const where = writeWhere(order(), plan);
    expect(where.AND[1].OR).toEqual([
      { refundSettledAt: null },
      { refundSettledAt: { isSet: false } },
    ]);
    // Nothing to protect when this pass is not writing a stamp.
    expect(writeWhere(order(), planFor(order({ refundSettledAt: at }), at)).AND).toHaveLength(1);
  });
});

describe("backfill-refund-settled: the read is the filter, not the fake", () => {
  // The pass's own claim is "this reads only settled, undeleted rows with committed money".
  // These cases hold it to that by driving `main` over a mixed table: every row the read
  // should not return is one the fake would have handed over before, and it changes the
  // counts and the report's first line when it gets through.
  it("reads only settled, undeleted rows with committed money", async () => {
    const client = fakeClient([
      order({ id: "order-settled" }),
      order({ id: "order-zero-committed", refundedMinor: 0 }),
      order({ id: "order-deleted", isDeleted: true }),
      order({ id: "order-pending", refundStatus: "pending" }),
      order({ id: "order-already-marked", refundSettledMinor: 150_00 }),
    ]);
    const logged: string[] = [];
    const result = await main({ apply: false, prisma: client as any, log: (line: string) => logged.push(line) });

    // One row out of five came back, and the report says one.
    expect(logged[0]).toBe("1 settled order(s) with no settled marker (report only, --apply writes)");
    expect(result).toEqual({ written: 1, skipped: 0, failed: 0 });
    expect(logged.some((line) => line.includes("would write order-settled"))).toBe(true);

    // A row the read let through would be named in the log even as a skip, so naming its
    // absence is naming the filter's work rather than the fixture's silence.
    const named = logged.join("\n");
    for (const id of ["order-zero-committed", "order-deleted", "order-pending", "order-already-marked"]) {
      expect(named).not.toContain(id);
    }
  });

  it("writes under the guard only for the row the read returned", async () => {
    const client = fakeClient([order({ id: "order-settled" }), order({ id: "order-deleted", isDeleted: true })]);
    const result = await main({ apply: true, prisma: client as any, log: quiet });

    expect(result).toEqual({ written: 1, skipped: 0, failed: 0 });
    expect(client.orders.updateMany).toHaveBeenCalledTimes(1);
    const [args] = (client.orders.updateMany as jest.Mock).mock.calls[0];
    expect(args.where.id).toBe("order-settled");
  });

  it("reads a row whose marker key was never written, not only one set to null", async () => {
    // The other half of the absent arm: `{ refundSettledMinor: null }` answers for the
    // explicit null, and `{ refundSettledMinor: { isSet: false } }` is the only arm that
    // answers for a row where the key was never written. Without this row that arm is text
    // in the query that no case can fail.
    const client = fakeClient([
      orderWithoutMarker({ id: "order-absent-marker" }),
      order({ id: "order-priced", refundSettledMinor: 150_00 }),
    ]);
    const result = await main({ apply: true, prisma: client as any, log: quiet });

    expect(result).toEqual({ written: 1, skipped: 0, failed: 0 });
    expect(client.orders.updateMany).toHaveBeenCalledTimes(1);
    expect((client.orders.updateMany as jest.Mock).mock.calls[0][0].where.id).toBe("order-absent-marker");
  });

  it("reads a row whose marker is the zero the old arithmetic left, and not a priced one", async () => {
    const client = fakeClient([
      order({ id: "order-zero-marker", refundSettledMinor: 0 }),
      order({ id: "order-priced", refundSettledMinor: 150_00 }),
    ]);
    const result = await main({ apply: true, prisma: client as any, log: quiet });

    expect(result).toEqual({ written: 1, skipped: 0, failed: 0 });
    expect(client.orders.updateMany).toHaveBeenCalledTimes(1);
    expect((client.orders.updateMany as jest.Mock).mock.calls[0][0].where.id).toBe("order-zero-marker");
  });
});

describe("backfill-refund-settled: the pass itself", () => {
  it("writes nothing when it is report-only", async () => {
    const client = fakeClient([order()]);
    const result = await main({ apply: false, prisma: client as any, log: quiet });
    expect(client.orders.updateMany).not.toHaveBeenCalled();
    expect(result).toEqual({ written: 1, skipped: 0, failed: 0 });
  });

  it("writes once, under the guard, when it is applied", async () => {
    const client = fakeClient([order()]);
    const result = await main({ apply: true, prisma: client as any, log: quiet });
    expect(client.orders.updateMany).toHaveBeenCalledTimes(1);
    const [args] = (client.orders.updateMany as jest.Mock).mock.calls[0];
    expect(args.data).toEqual({ refundSettledMinor: 300_00, refundSettledAt: at });
    expect(args.where.isDeleted).toBe(false);
    expect(args.where.AND[1].OR).toEqual([
      { refundSettledAt: null },
      { refundSettledAt: { isSet: false } },
    ]);
    expect(result).toEqual({ written: 1, skipped: 0, failed: 0 });
  });

  it("counts a row that moved under it as skipped, not written", async () => {
    const client = fakeClient([order()], { createdAt: at }, jest.fn(async () => ({ count: 0 })));
    const result = await main({ apply: true, prisma: client as any, log: quiet });
    expect(result).toEqual({ written: 0, skipped: 1, failed: 0 });
  });

  it("carries on past a row that throws, and reports the counts", async () => {
    const rows = [order({ id: "order-1" }), order({ id: "order-2" })];
    const updateMany = jest
      .fn()
      .mockRejectedValueOnce(new Error("connection reset"))
      .mockResolvedValueOnce({ count: 1 });
    const client = fakeClient(rows, { createdAt: at }, updateMany);
    const result = await main({ apply: true, prisma: client as any, log: quiet });
    expect(updateMany).toHaveBeenCalledTimes(2);
    expect(result).toEqual({ written: 1, skipped: 0, failed: 1 });
  });
});

describe("backfill-refund-settled: the command line decides whether it writes", () => {
  // The whole reason this group exists: every other case in this file passes `apply`
  // explicitly, which is how an inverted default survived review. These drive the reader the
  // script itself uses, with the argv a person would type.
  const originalArgv = process.argv;
  afterEach(() => {
    process.argv = originalArgv;
  });

  it("reports and writes nothing when it is run with no arguments", async () => {
    process.argv = ["node", "scripts/backfill-refund-settled.js"];
    expect(applyFromArgv()).toBe(false);
    const client = fakeClient([order()]);
    const logged: string[] = [];
    const result = await main({ prisma: client as any, log: (line: string) => logged.push(line) });
    expect(client.orders.updateMany).not.toHaveBeenCalled();
    expect(result).toEqual({ written: 1, skipped: 0, failed: 0 });
    // The output has to be believable on its own, without knowing which run produced it.
    expect(logged[0]).toContain("(report only, --apply writes)");
    expect(logged[logged.length - 1]).toBe("1 order(s) would be written, 0 left alone, 0 failed");
  });

  it("writes when --apply is the only flag, and says so", async () => {
    process.argv = ["node", "scripts/backfill-refund-settled.js", "--apply"];
    expect(applyFromArgv()).toBe(true);
    const client = fakeClient([order()]);
    const logged: string[] = [];
    const result = await main({ prisma: client as any, log: (line: string) => logged.push(line) });
    expect(client.orders.updateMany).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ written: 1, skipped: 0, failed: 0 });
    expect(logged[0]).not.toContain("report only");
    expect(logged[logged.length - 1]).toBe("1 order(s) written, 0 left alone, 0 failed");
  });

  it("writes nothing when --dry-run is passed, even beside --apply", async () => {
    process.argv = ["node", "scripts/backfill-refund-settled.js", "--apply", "--dry-run"];
    expect(applyFromArgv()).toBe(false);
    const client = fakeClient([order()]);
    await main({ prisma: client as any, log: quiet });
    expect(client.orders.updateMany).not.toHaveBeenCalled();
  });

  it("still writes when a caller passes apply itself, whatever argv says", async () => {
    process.argv = ["node", "scripts/backfill-refund-settled.js"];
    const client = fakeClient([order()]);
    await main({ apply: true, prisma: client as any, log: quiet });
    expect(client.orders.updateMany).toHaveBeenCalledTimes(1);
  });
});

describe("backfill-refund-settled: a command line that is not the documented one is refused", () => {
  // Every spelling below used to read as "no --apply", so the pass printed
  // "(report only, --apply writes)" and exited 0 - and a wrapper checking $? called a
  // typo'd write a successful report. The opposite spellings, `--apply --dryrun` and
  // `--apply --dry-run=true`, wrote. A refusal has to name the token, because the operator
  // has to be able to see which character was wrong.
  const originalArgv = process.argv;
  afterEach(() => {
    process.argv = originalArgv;
  });

  const base = ["node", "scripts/backfill-refund-settled.js"];
  const typos = ["--apply=true", "--APPLY", "--aply", "-a", "--no-apply", "apply", "--", "--dryrun", "--dry-run=true"];

  const refusal = (argv: string[]) => {
    try {
      applyFromArgv(argv);
    } catch (error: any) {
      return error;
    }
    return null;
  };

  it.each(typos)("refuses %s and names it", (token) => {
    const error = refusal([...base, token]);
    expect(error).not.toBeNull();
    expect(error.tokens).toEqual([token]);
    expect(error.message).toContain(JSON.stringify(token));
  });

  it("refuses a dry run spelled --dryrun even beside --apply, rather than writing", () => {
    const error = refusal([...base, "--apply", "--dryrun"]);
    expect(error).not.toBeNull();
    expect(error.tokens).toEqual(["--dryrun"]);
    expect(error.message).toContain('"--dryrun"');
  });

  it("accepts exactly the two documented tokens, in either order", () => {
    expect(applyFromArgv([...base, "--apply"])).toBe(true);
    expect(applyFromArgv([...base, "--dry-run"])).toBe(false);
    expect(applyFromArgv([...base, "--apply", "--dry-run"])).toBe(false);
    expect(applyFromArgv([...base, "--dry-run", "--apply"])).toBe(false);
    expect(applyFromArgv(base)).toBe(false);
  });
});

describe("backfill-refund-settled: the exit status says whether it wrote", () => {
  // The reason the whole finding matters: a wrapper reads the process status, not this
  // module. 0 has to mean "it wrote" and the report has to be a number of its own.
  const base = ["node", "scripts/backfill-refund-settled.js"];
  const quietError = () => undefined;
  const ran = (result: any) => async () => result;

  it("exits 0 when it wrote, 2 when it only reported, 1 when a row failed", async () => {
    const wrote = await runCli({ argv: [...base, "--apply"], run: ran({ written: 1, skipped: 0, failed: 0 }), log: quiet, error: quietError });
    const reported = await runCli({ argv: base, run: ran({ written: 1, skipped: 0, failed: 0 }), log: quiet, error: quietError });
    const failed = await runCli({ argv: [...base, "--apply"], run: ran({ written: 0, skipped: 0, failed: 1 }), log: quiet, error: quietError });

    expect(wrote).toBe(0);
    expect(reported).toBe(2);
    expect(failed).toBe(1);
    // The two a caller has to tell apart are not the same number.
    expect(reported).not.toBe(wrote);
  });

  it("hands the parsed apply to the pass, and --dry-run still beats --apply there", async () => {
    const seen: boolean[] = [];
    const run = jest.fn(async ({ apply }: { apply: boolean }) => {
      seen.push(apply);
      return { written: 0, skipped: 0, failed: 0 };
    });
    await runCli({ argv: [...base, "--apply"], run, log: quiet, error: quietError });
    await runCli({ argv: [...base, "--apply", "--dry-run"], run, log: quiet, error: quietError });

    expect(seen).toEqual([true, false]);
  });

  it("refuses a typo without running the pass, and says which token", async () => {
    const run = jest.fn(ran({ written: 1, skipped: 0, failed: 0 }));
    const said: string[] = [];
    const code = await runCli({ argv: [...base, "--aply"], run, log: quiet, error: (line: string) => said.push(line) });

    expect(run).not.toHaveBeenCalled();
    expect(code).toBe(3);
    expect(said.join("\n")).toContain("--aply");
  });

  it("exits 3, not 0, when the script itself is run with a typo", () => {
    // The end-to-end half: the number the shell sees, from the process a wrapper runs.
    const result = spawnSync(process.execPath, ["scripts/backfill-refund-settled.js", "--aply"], {
      cwd: path.join(__dirname, "../.."),
      encoding: "utf8",
    });
    expect(result.status).toBe(3);
    expect(result.stderr).toContain("--aply");
  });
});
