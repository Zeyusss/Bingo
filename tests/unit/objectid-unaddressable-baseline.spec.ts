// The residue check for the ObjectId migration: an unaddressable row reds unless the baseline
// records it, and the baseline is a file rather than a list in the script. The migration's own
// behaviour against a database is tests/integration/migrate-string-objectids.spec.ts; these cases
// are the comparison, which needs no database and so can be shown failing on a small box.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const SCRIPT = path.join(__dirname, "../../scripts/objectid-unaddressable-baseline.mjs");
const ACCEPTED = "6b1d428bc8fc4f0d80a44d24";
const SECOND = "not-a-hex-row-id";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "objectid-baseline-"));

const write = (dir: string, name: string, value: unknown) => {
  const file = path.join(dir, name);
  fs.writeFileSync(file, JSON.stringify(value));
  return file;
};

const run = (rows: unknown[], baseline: unknown) => {
  const dir = tmp();
  try {
    const rowsFile = write(dir, "rows.json", rows);
    const baselineFile = write(dir, "baseline.json", baseline);
    const stdout = execFileSync(process.execPath, [SCRIPT, "--rows", rowsFile, "--baseline", baselineFile], { encoding: "utf8" });
    return { code: 0, stdout };
  } catch (error: any) {
    return { code: error.status ?? 1, stdout: String(error.stdout ?? ""), stderr: String(error.stderr ?? "") };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

const row = (rowId: string, column = "orderId", collection = "order_cases") => ({
  collection,
  column,
  rowId,
  label: rowId === ACCEPTED ? "ORD-1119" : "CASE-1",
  original: "x",
  reason: "its own _id is not an ObjectId, so it cannot be addressed by one",
});

const entry = (rowId: string) => ({ rowId, label: "ORD-1119", reason: "kept as the check's real instance" });

const baselineOf = (rows: unknown[]) => ({ note: "test", recordedOn: "test", rows });

describe("the ObjectId migration's unaddressable baseline", () => {
  it("exits 2 when a second unaddressable row is not recorded", () => {
    const { code, stdout } = run([row(ACCEPTED), row(SECOND)], baselineOf([entry(ACCEPTED)]));
    expect(code).toBe(2);
    expect(stdout).toContain(SECOND);
    expect(stdout).not.toContain(`  ${ACCEPTED}`);
  });

  it("exits 2 when the accepted row is removed from the baseline", () => {
    const { code, stdout } = run([row(ACCEPTED)], baselineOf([]));
    expect(code).toBe(2);
    expect(stdout).toContain("not recorded");
    expect(stdout).toContain(ACCEPTED);
  });

  it("exits 0, not 2, on a database holding no unaddressable row", () => {
    const { code, stdout } = run([], baselineOf([entry(ACCEPTED)]));
    expect(code).toBe(0);
    // Recorded and not seen is printed, so an empty database is distinguishable from a clean one.
    expect(stdout).toContain("not seen in this database");
    expect(stdout).toContain(ACCEPTED);
  });

  it("reads the baseline rather than carrying the list in the script", () => {
    const rows = [row(ACCEPTED)];
    expect(run(rows, baselineOf([entry(ACCEPTED)])).code).toBe(0);
    expect(run(rows, baselineOf([])).code).toBe(2);
  });

  it("counts a row once however many columns it was found under", () => {
    const rows = [row(ACCEPTED, "userId", "orders"), row(ACCEPTED, "shopId", "orders")];
    const { code, stdout } = run(rows, baselineOf([entry(ACCEPTED)]));
    expect(code).toBe(0);
    expect(stdout).not.toContain("not recorded");
  });

  it("fails rather than accepting an entry that carries no reason", () => {
    const { code, stderr } = run([row(ACCEPTED)], baselineOf([{ rowId: ACCEPTED }]));
    expect(code).toBe(1);
    expect(stderr).toContain("no reason");
  });
});

// The classifier the migration uses, exercised through the module itself: an ObjectId reply is
// addressable, and a string is not, however much it looks like one.
const classify = (values: unknown[]) => {
  const program = `import { isAddressableId } from ${JSON.stringify(pathToFileURL(SCRIPT).href)};
    const values = JSON.parse(process.argv[1]);
    console.log(JSON.stringify(values.map((value) => isAddressableId(value))));`;
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", program, JSON.stringify(values)], { encoding: "utf8" });
  return JSON.parse(out);
};

describe("the code a run ends on", () => {
  // Two kinds of failure, and they are not one count. A reference column holding a string is a row to
  // repair; an unaddressable row the baseline does not record, or a baseline that cannot be read, is a
  // run whose answer is incomplete. check-objectid-columns.mjs used to fold the second into the first,
  // so a gate could not tell "there are rows" from "this file no longer describes this database" -
  // and a deploy that reads the code has to be able to.
  const exitCodeFor = (input: unknown) => {
    const program = `import { exitCodeFor } from ${JSON.stringify(pathToFileURL(SCRIPT).href)};
      console.log(exitCodeFor(JSON.parse(process.argv[1])));`;
    const out = execFileSync(process.execPath, ["--input-type=module", "-e", program, JSON.stringify(input)], {
      encoding: "utf8",
    });
    return Number(out.trim());
  };

  it("answers 0 for a run that found nothing and could not decide nothing", () => {
    expect(exitCodeFor({ findings: 0, residue: 0 })).toBe(0);
    expect(exitCodeFor({})).toBe(0);
  });

  it("answers 1 for findings, which is a run that measured everything it set out to", () => {
    expect(exitCodeFor({ findings: 1, residue: 0 })).toBe(1);
    expect(exitCodeFor({ findings: 4, residue: 0 })).toBe(1);
  });

  it("answers 2 for residue, which is a run that could not decide", () => {
    expect(exitCodeFor({ findings: 0, residue: 1 })).toBe(2);
  });

  it("answers 2 when both are present, because a 1 would read as the smaller problem", () => {
    // The run cannot say the reference columns are clean while a row it cannot address is
    // unaccounted for: the baseline is the file that decides which rows are accepted, and it is the
    // one that needs a person first.
    expect(exitCodeFor({ findings: 3, residue: 1 })).toBe(2);
  });
});

describe("what counts as addressable", () => {
  it("treats an ObjectId reply as addressable and a string of 24 hex characters as not", () => {
    expect(classify([{ $oid: ACCEPTED }, ACCEPTED, SECOND, null])).toEqual([true, false, false, false]);
  });
});
