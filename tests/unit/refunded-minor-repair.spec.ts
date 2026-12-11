// The one-off pass over rows written before the settle fix. `refundedMinor` is the cap the
// next decision reads, and on a settled hand refund it should equal the marker - the money
// that moved - so the cases below are about the three things that keep the pass narrow: it
// reads only settled rows that carry a marker, it only ever takes an overstatement off, and
// every write is pinned on the row still being the one that was read.
//
// The last group drives `main` against a fake client that evaluates the where it is handed
// rather than answering it, because a double that answers keeps every clause of a where
// deletable with the suite green - and the guard on this write is the whole safety story for
// a pass that rewrites a money column on live rows.
const {
  planFor,
  rowsWhere,
  writeWhere,
  parseArgv,
  applyFromArgv,
  main,
  RefusedArgument,
  EXIT_CODES,
} = require("../../scripts/repair-refunded-minor.js");

import { spawnSync } from "node:child_process";
import { readFileSync, unlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const order = (over: any = {}) => ({
  id: "order-1",
  refundStatus: "refunded",
  refundedMinor: 140_00,
  refundSettledMinor: 100_00,
  // Every cap writer has written this since the column existed, and it is the row's own
  // statement that the marker is a whole figure rather than the write's own amount.
  refundSettledBaseMinor: 0,
  isDeleted: false,
  ...over,
});

// The where, evaluated. Equality on a scalar, `not: null`, and `isSet: false` - the shapes
// this script's two wheres use. Anything else throws, so a new clause cannot slip in and be
// silently ignored by the double.
const matches = (where: any, row: any): boolean => {
  for (const [key, condition] of Object.entries(where)) {
    if (key === "AND") {
      if (!(condition as any[]).every((clause) => matches(clause, row))) return false;
      continue;
    }
    if (key === "OR") {
      if (!(condition as any[]).some((clause) => matches(clause, row))) return false;
      continue;
    }
    const value = row[key];
    if (condition === null) {
      if (value !== null && value !== undefined) return false;
      continue;
    }
    if (condition && typeof condition === "object") {
      const spec: any = condition;
      if ("not" in spec) {
        if (spec.not === null ? value === null || value === undefined : value === spec.not) return false;
        continue;
      }
      if ("isSet" in spec) {
        const absent = value === null || value === undefined;
        if (spec.isSet === false ? !absent : absent) return false;
        continue;
      }
      if ("gt" in spec) {
        if (!(Number(value) > Number(spec.gt))) return false;
        continue;
      }
      throw new Error(`the double does not read the condition on ${key}: ${JSON.stringify(spec)}`);
    }
    if (value !== condition) return false;
  }
  return true;
};

const fakeClient = (rows: any[], onRead?: (table: any[]) => void) => {
  const table = rows.map((row) => ({ ...row }));
  return {
    table,
    orders: {
      findMany: async ({ where, select }: any) => {
        const found = table.filter((row) => matches(where, row));
        const read = found.map((row) => {
          const out: any = {};
          for (const key of Object.keys(select ?? {})) out[key] = row[key];
          return out;
        });
        // A writer landing after the read and before the pass's own write.
        onRead?.(table);
        return read;
      },
      updateMany: async ({ where, data }: any) => {
        const found = table.filter((row) => matches(where, row));
        for (const row of found) Object.assign(row, data);
        return { count: found.length };
      },
    },
    $disconnect: async () => {},
  };
};

describe("the plan for one order", () => {
  it("takes the excess over the marker off the committed figure", () => {
    expect(planFor(order())).toEqual({
      write: true,
      reason: "overstated",
      gap: 40_00,
      refundedMinor: 100_00,
    });
  });

  it("leaves a row whose committed figure is already the marker", () => {
    expect(planFor(order({ refundedMinor: 100_00 }))).toEqual({ write: false, reason: "not_overstated" });
  });

  it("never raises a figure, whatever the marker says", () => {
    // The marker above the committed figure is the shape the floor exists for: a row that
    // reads low on committed. This pass only takes money off, so it leaves it alone rather
    // than lifting it to the marker.
    expect(planFor(order({ refundedMinor: 60_00, refundSettledMinor: 100_00 }))).toEqual({
      write: false,
      reason: "not_overstated",
    });
  });

  it("leaves a row with no marker alone: there is nothing to repair towards", () => {
    expect(planFor(order({ refundSettledMinor: null }))).toEqual({ write: false, reason: "no_marker" });
    expect(planFor(order({ refundSettledMinor: undefined }))).toEqual({ write: false, reason: "no_marker" });
  });

  it("leaves a row with no recorded base alone: its marker is not a whole figure", () => {
    // The pre-column shape. Before refundSettledBaseMinor existed the marker started at the
    // write's own amount, so on this row 100.00 is committed and 40.00 is recorded as moved -
    // and subtracting to the marker would take 60.00 off a row where the money had moved. On a
    // refunded row the committed figure is what every revenue reader subtracts, so that write
    // would raise the shop's reported revenue on an order that fully refunded. Named and left
    // to a person, not written.
    expect(planFor(order({ refundedMinor: 100_00, refundSettledMinor: 40_00, refundSettledBaseMinor: null }))).toEqual({
      write: false,
      reason: "no_base",
    });
    expect(planFor(order({ refundSettledBaseMinor: undefined }))).toEqual({ write: false, reason: "no_base" });
  });

  it("leaves a queued row alone: its committed figure is what a settle click pays out", () => {
    for (const status of ["manual", "manual_pending", "disputed", "none"]) {
      expect(planFor(order({ refundStatus: status }))).toEqual({ write: false, reason: "not_settled" });
    }
  });
});

describe("the wheres", () => {
  it("reads only settled, undeleted rows that carry a marker", () => {
    expect(rowsWhere()).toEqual({
      isDeleted: false,
      refundStatus: "refunded",
      refundSettledMinor: { not: null },
    });
  });

  it("pins the write on both figures it computed the target from", () => {
    expect(writeWhere(order())).toEqual({
      id: "order-1",
      isDeleted: false,
      refundStatus: "refunded",
      refundedMinor: 140_00,
      refundSettledMinor: 100_00,
    });
  });
});

describe("the command line", () => {
  it("writes only when --apply is the flag", () => {
    expect(applyFromArgv(["node", "script"])).toBe(false);
    expect(applyFromArgv(["node", "script", "--apply"])).toBe(true);
    expect(applyFromArgv(["node", "script", "--dry-run"])).toBe(false);
  });

  it("lets --dry-run beat --apply on the same line", () => {
    expect(applyFromArgv(["node", "script", "--apply", "--dry-run"])).toBe(false);
    expect(applyFromArgv(["node", "script", "--dry-run", "--apply"])).toBe(false);
  });

  it("takes a run-record path as a value, and refuses the flag without one", () => {
    expect(parseArgv(["node", "script", "--report", "/tmp/run.json", "--apply"]).report).toBe("/tmp/run.json");
    expect(parseArgv(["node", "script", "--report=/tmp/run.json"]).report).toBe("/tmp/run.json");
    // A flag with no value, or with another flag where the value should be, is refused rather
    // than silently treated as absent: a run that wrote money and no record is the thing this
    // argument exists to prevent.
    expect(parseArgv(["node", "script", "--report"]).refused).toEqual(["--report"]);
    expect(parseArgv(["node", "script", "--report", "--apply"]).refused).toEqual(["--report"]);
    expect(parseArgv(["node", "script", "--report="]).refused).toEqual(["--report="]);
  });

  it("refuses every spelling that is not one of the two flags, by name", () => {
    for (const token of ["--apply=true", "--APPLY", "--aply", "-a", "--no-apply", "apply", "--", "--dryrun"]) {
      expect(() => applyFromArgv(["node", "script", token])).toThrow(RefusedArgument);
      const parsed = parseArgv(["node", "script", token]);
      expect(parsed.refused).toEqual([token]);
      // A refused token never reads as --apply, so a typo cannot write.
      expect(parsed.apply).toBe(false);
    }
  });
});

describe("the pass", () => {
  const lines: string[] = [];
  const log = (line: string) => lines.push(String(line));
  beforeEach(() => {
    lines.length = 0;
  });

  it("reports the population and writes nothing when --apply is not passed", async () => {
    const prisma = fakeClient([
      order({ id: "overstated", refundedMinor: 140_00, refundSettledMinor: 100_00 }),
      order({ id: "already-marked", refundedMinor: 100_00, refundSettledMinor: 100_00 }),
      order({ id: "no-marker", refundedMinor: 140_00, refundSettledMinor: null }),
      order({ id: "queued", refundStatus: "manual_pending" }),
    ]);

    const result = await main({ apply: false, prisma, log });

    // Two rows come back from the read (the overstated one and the one already at its
    // marker); the no-marker and queued rows never match the read's where at all, so they are
    // not "left alone" - they were not read.
    expect(result).toEqual({ written: 1, skipped: 1, failed: 0, takenOff: 40_00, understated: 0 });
    expect(lines[0]).toContain("(2 read, 1 left alone)");
    // Nothing was written: every row is exactly as it was read.
    expect(prisma.table.find((row: any) => row.id === "overstated").refundedMinor).toBe(140_00);
    // The population is printed before anything could be written, and it is the count.
    expect(lines[0]).toContain("1 settled order(s) carry more committed than moved");
    expect(lines[0]).toContain("report only");
    expect(lines[1]).toContain("4000 minor units would come off");
    expect(lines.some((line) => line.includes("overstated: refundedMinor 14000 -> 10000"))).toBe(true);
  });

  it("writes the overstated rows under the guard and leaves the rest alone", async () => {
    const prisma = fakeClient([
      order({ id: "overstated", refundedMinor: 140_00, refundSettledMinor: 100_00 }),
      order({ id: "already-marked", refundedMinor: 100_00, refundSettledMinor: 100_00 }),
      order({ id: "no-marker", refundedMinor: 140_00, refundSettledMinor: null }),
    ]);

    const result = await main({ apply: true, prisma, log });

    expect(result).toEqual({ written: 1, skipped: 1, failed: 0, takenOff: 40_00, understated: 0 });
    expect(prisma.table.find((row: any) => row.id === "overstated").refundedMinor).toBe(100_00);
    expect(prisma.table.find((row: any) => row.id === "already-marked").refundedMinor).toBe(100_00);
    expect(prisma.table.find((row: any) => row.id === "no-marker").refundedMinor).toBe(140_00);
  });

  it("names the rows it declines instead of only counting them", async () => {
    // A pass that silently declines is the same defect in a quieter form: the person running it
    // has to be able to see which rows it would not touch and why, before anything is written.
    const prisma = fakeClient([
      order({ id: "overstated", refundedMinor: 140_00, refundSettledMinor: 100_00 }),
      order({ id: "pre-column", refundedMinor: 100_00, refundSettledMinor: 40_00, refundSettledBaseMinor: null }),
      // The other half of the same defect: committed below what moved. Not repaired here.
      order({ id: "understated", refundedMinor: 60_00, refundSettledMinor: 100_00 }),
    ]);

    const result = await main({ apply: true, prisma, log });

    expect(result).toEqual({ written: 1, skipped: 2, failed: 0, takenOff: 40_00, understated: 1 });
    // Counted and printed as its own line, so "0 rows over" cannot read as "the field is clean".
    expect(lines.some((line) => line.includes("1 settled row(s) carry less committed than moved, not repaired here"))).toBe(true);
    // The pre-column row is untouched, and it is named with the reason.
    expect(prisma.table.find((row: any) => row.id === "pre-column").refundedMinor).toBe(100_00);
    expect(lines.some((line) => line.includes("decline pre-column: no_base"))).toBe(true);
  });

  it("refuses a row that moved between the read and the write instead of restating it", async () => {
    // A settle lands while the pass runs: the committed figure on the row is no longer the
    // one the target was computed from, so the pinned where matches nothing.
    const prisma = fakeClient([order({ id: "moved", refundedMinor: 140_00, refundSettledMinor: 100_00 })], (table) => {
      table[0].refundedMinor = 120_00;
    });

    const result = await main({ apply: true, prisma, log });

    expect(result.written).toBe(0);
    expect(result.skipped).toBe(1);
    expect(lines.some((line) => line.includes("skip moved: the row moved while this ran"))).toBe(true);
    // The row carries what the settle left, not the figure this pass had computed.
    expect(prisma.table[0].refundedMinor).toBe(120_00);
  });

  it("writes a run record in both modes, so the number reported is the number on file", async () => {
    // A pass that rewrites a money column leaves no trace but stdout otherwise, so a production
    // run is only as auditable as whoever captured the terminal. The record is written on a dry
    // run too, because the figure a person reports before writing should be the one on disk.
    const file = path.join(os.tmpdir(), `repair-refunded-minor-${process.pid}-${Date.now()}.json`);
    const prisma = fakeClient([
      order({ id: "overstated", refundedMinor: 140_00, refundSettledMinor: 100_00 }),
      order({ id: "pre-column", refundedMinor: 100_00, refundSettledMinor: 40_00, refundSettledBaseMinor: null }),
    ]);
    try {
      await main({ apply: false, report: file, prisma, log });
      const record = JSON.parse(readFileSync(file, "utf8"));
      expect(record).toMatchObject({
        mode: "dry-run",
        read: 2,
        written: 1,
        minorUnitsTakenOff: 40_00,
        understatedNotRepaired: 0,
        failed: 0,
        declined: [{ id: "pre-column", reason: "no_base" }],
      });
      expect(typeof record.startedAt).toBe("string");
      expect(typeof record.finishedAt).toBe("string");
      // The dry run wrote nothing, and the record says so rather than implying a write.
      expect(prisma.table.find((row: any) => row.id === "overstated").refundedMinor).toBe(140_00);
    } finally {
      try {
        unlinkSync(file);
      } catch {
        // nothing to clean up
      }
    }
  });

  it("counts a failing row and keeps going, so the report says what landed", async () => {
    const prisma = fakeClient([
      order({ id: "first", refundedMinor: 140_00, refundSettledMinor: 100_00 }),
      order({ id: "second", refundedMinor: 160_00, refundSettledMinor: 100_00 }),
    ]);
    const updateMany = prisma.orders.updateMany;
    let calls = 0;
    prisma.orders.updateMany = async (args: any) => {
      calls += 1;
      if (calls === 1) throw new Error("write conflict");
      return updateMany(args);
    };

    const result = await main({ apply: true, prisma, log });

    expect(result).toEqual({ written: 1, skipped: 0, failed: 1, takenOff: 60_00, understated: 0 });
    expect(lines.some((line) => line.includes("failed first: write conflict"))).toBe(true);
    expect(prisma.table.find((row: any) => row.id === "second").refundedMinor).toBe(100_00);
  });
});

describe("the script itself", () => {
  const script = path.join(__dirname, "..", "..", "scripts", "repair-refunded-minor.js");

  it("exits 3 and reads nothing when the command line is refused", () => {
    const run = spawnSync(process.execPath, [script, "--apply=true"], {
      encoding: "utf8",
      env: { ...process.env, DATABASE_URL: "postgresql://nobody@127.0.0.1:1/none" },
    });
    expect(run.status).toBe(EXIT_CODES.refused);
    expect(run.stderr).toContain('refusing "--apply=true"');
    // Refused before the client: a refused line must not reach the database at all.
    expect(run.stderr).not.toContain("PrismaClient");
  });

  it("exits 1 and writes nothing when there is no database to read", () => {
    // The honest local answer: this pass cannot be measured without a database, so it fails
    // rather than reporting a population of zero it did not see.
    const run = spawnSync(process.execPath, [script], {
      encoding: "utf8",
      env: { ...process.env, DATABASE_URL: "postgresql://nobody@127.0.0.1:1/none" },
    });
    expect(run.status).toBe(EXIT_CODES.failed);
    expect(run.stdout).not.toContain("would be written");
  });
});
