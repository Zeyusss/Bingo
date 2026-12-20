// The guard's own cases. tests/unit/optional-column-filters.spec.ts proves the paired shapes
// against a real database; this proves the check that fails when a builder is written unpaired.
// Each case builds a small tree and runs the guard against it, so a red case here is the same code
// path CI takes, not a description of it.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const SCRIPT = path.join(__dirname, "../../scripts/check-optional-column-filters.mjs");
const SCHEMA = `model Order {\n  id        String  @id\n  refundStatus String?\n}\n`;

const run = (files: Record<string, string>, allow: unknown[] = []) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "optional-column-guard-"));
  fs.mkdirSync(path.join(root, "prisma"), { recursive: true });
  fs.mkdirSync(path.join(root, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(root, "prisma/schema.prisma"), SCHEMA);
  fs.writeFileSync(path.join(root, "scripts/optional-column-filters.allow.json"), JSON.stringify({ entries: allow }));
  for (const [name, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), body);
  }
  try {
    const stdout = execFileSync("node", [SCRIPT, "--root", root], { encoding: "utf8" });
    return { code: 0, stdout };
  } catch (error: any) {
    return { code: error.status ?? 1, stdout: String(error.stdout ?? "") };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
};

const UNPAIRED = `
export const buildOrderWhere = () => ({
  refundStatus: null,
});
`;

const PAIRED = `
export const buildOrderWhere = () => ({
  OR: [{ refundStatus: null }, { refundStatus: { isSet: false } }],
});
`;

describe("optional-column filter guard", () => {
  it("fails a builder that spells an absent optional value as a bare null", () => {
    const { code, stdout } = run({ "apps/order-service/src/builders.ts": UNPAIRED });
    expect(code).toBe(1);
    expect(stdout).toContain("unpaired null");
    expect(stdout).toContain("refundStatus");
  });

  it("passes the same builder once the null is paired with isSet: false", () => {
    const { code, stdout } = run({ "apps/order-service/src/builders.ts": PAIRED });
    expect(code).toBe(0);
    expect(stdout).toContain("0 unpaired");
  });

  it("covers a reviewed finding through an entry keyed to the function hash", () => {
    const files = { "apps/order-service/src/builders.ts": UNPAIRED };
    const first = run(files);
    const fnHash = /fnHash ([0-9a-f]{16})/.exec(first.stdout)?.[1];
    expect(fnHash).toBeTruthy();
    const { code, stdout } = run(files, [
      { file: "apps/order-service/src/builders.ts", field: "refundStatus", fnHash, reason: "reviewed for this case" },
    ]);
    expect(code).toBe(0);
    expect(stdout).toContain("acknowledged");
  });

  it("fails the entry once the function around the finding changes, so the entry cannot outlive its reason", () => {
    const files = { "apps/order-service/src/builders.ts": UNPAIRED };
    const first = run(files);
    const fnHash = /fnHash ([0-9a-f]{16})/.exec(first.stdout)?.[1];
    const changed = {
      "apps/order-service/src/builders.ts": UNPAIRED.replace(
        "refundStatus: null,",
        "refundStatus: null,\n  deletedAt: null,",
      ),
    };
    const { code, stdout } = run(changed, [
      { file: "apps/order-service/src/builders.ts", field: "refundStatus", fnHash, reason: "reviewed for this case" },
    ]);
    expect(code).toBe(1);
    expect(stdout).toContain("dead allow-list entry");
  });
});

// The census: what the walk met, and what it could not follow. The skips are not findings - a
// clause built another way is out of scope on purpose, and a guard that reds on a legitimate
// builder is a guard that gets switched off - but they are printed with their file and line, so
// the population is in the run's output instead of in nobody's notes.
describe("the census the guard prints", () => {
  it("counts what it read, and says so on one line", () => {
    const { code, stdout } = run({ "apps/x/orders.ts": PAIRED });
    expect(code).toBe(0);
    expect(stdout).toMatch(/\d+ file\(s\) read/);
    expect(stdout).toMatch(/\d+ where: site\(s\)/);
    expect(stdout).toMatch(/\d+ not followed/);
  });

  it("names a site it cannot follow instead of passing over it, and does not fail on it", () => {
    // A `where:` whose value is a call is the shape a new builder takes when it is not a literal in
    // the file that calls it. Out of scope, counted, and named - which is the whole point: the run
    // that reads it says so.
    // A followed clause beside it, because a tree with nothing followed is the other refusal: this
    // case is about the skip being named, not about measuring nothing.
    const { code, stdout } = run({
      "apps/x/orders.ts": `${PAIRED}\nexport const read = (db) => db.orders.findMany({ where: buildOrderWhere(1) });\n`,
    });
    expect(code).toBe(0);
    expect(stdout).toContain("out of scope and not findings");
    expect(stdout).toMatch(/unread: apps\/x\/orders\.ts:\d+ where: buildOrderWhere\(1\)/);
  });

  it("refuses a run that measured nothing, rather than reporting a clean tree", () => {
    // Zero files read is what a moved root or a changed extension looks like from here, and zero
    // findings from zero files is not a green run.
    const { code, stdout } = run({});
    expect(code).toBe(2);
    expect(stdout).toContain("measured nothing");
  });
});
