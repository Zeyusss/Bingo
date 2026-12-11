// The freeze read guard is proved by fixtures, not by the repo it reads.
//
// Row 1133 shipped a widened predicate that was inert because the read in front of it
// asked for `pending` or `approved` only. A predicate test cannot see that: it feeds the
// predicate a row the query would never return. These trees are the three shapes the guard
// has to get right, and they carry a .txt suffix so the real scan never reads them.
import fs from "fs";
import os from "os";
import path from "path";

const { scan, findCalls, SCOPE } = require("../../scripts/check-withdrawal-freeze-read");

const FIXTURES = path.join(__dirname, "fixtures/withdrawal-freeze");

function materialise(name: string): string {
  const source = path.join(FIXTURES, name);
  const target = fs.mkdtempSync(path.join(os.tmpdir(), `withdrawal-freeze-${name}-`));
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const from = path.join(dir, entry.name);
      const to = path.join(target, path.relative(source, from)).replace(/\.txt$/, "");
      if (entry.isDirectory()) {
        fs.mkdirSync(to, { recursive: true });
        walk(from);
      } else {
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.copyFileSync(from, to);
      }
    }
  };
  walk(source);
  return target;
}

describe("the withdrawal freeze read guard", () => {
  it("reports a read that builds its own status set", () => {
    const result = scan(materialise("inline"));
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0].why).toMatch(/no unfinishedWithdrawalsWhere/);
    expect(result.calls[0]).toMatchObject({ usesBuilder: false, operation: "findMany" });
  });

  it("passes a read that asks through the shared builder", () => {
    const result = scan(materialise("shared"));
    expect(result.violations).toEqual([]);
    expect(result.calls).toHaveLength(1);
    expect(result.calls[0].usesBuilder).toBe(true);
  });

  it("fails closed when it finds no read to compare", () => {
    const result = scan(materialise("none"));
    expect(result.violations).toHaveLength(1);
    expect(result.violations[0].why).toMatch(/nothing to compare/);
  });

  // The first version of this guard keyed its exemptions by file, so allow-listing a file
  // for two caps sums exempted every read in it - including one that built its status set
  // inline. A declaration is a number, and a number that stops matching its reads is the
  // failure, whether it grew or shrank.
  it("fails when an entry declares more or fewer reads than it covers", () => {
    const result = scan(materialise("inline"), [
      { match: `${SCOPE}/destination.ts`, exempts: 2, reason: "declared twice by mistake" },
    ]);
    expect(
      result.violations.some((violation: any) => /declares 2 exempt read\(s\) and covers 1/.test(violation.why)),
    ).toBe(true);
  });

  it("walks the whole order service, because the caps sums it watches live outside the controllers", () => {
    // Row 1334 moved the per-recipient caps sum into apps/order-service/src/utils, where a
    // controller-only walk could not see it - so the guard reported clean while the read it
    // exists to find sat one directory away. Narrowing SCOPE back reds this line and the four
    // entries below that name files under src/utils.
    expect(SCOPE).toBe("apps/order-service/src");
  });

  it("treats a read by id as out of scope, because it has no status set to get wrong", () => {
    const calls = findCalls(
      "x.ts",
      'prisma.withdrawal_requests.findUnique({ where: { id }, select: { id: true, status: true } })',
    );
    expect(calls[0].filtersStatus).toBe(false);
  });

  it("reports a file under the scope the walk cannot read, because a read there would be invisible", () => {
    // The coverage claim, driven: the walk reads .ts product files only, so a read of
    // withdrawal_requests in another extension is a place the guard cannot see into. It is
    // reported by name rather than passing as a clean run, which is the failure mode this whole
    // row is about - a guard that is green and blind.
    const tree = materialise("none");
    const stray = path.join(tree, SCOPE, "utils/legacy.mjs");
    fs.mkdirSync(path.dirname(stray), { recursive: true });
    fs.writeFileSync(
      stray,
      'export const stale = () => prisma.withdrawal_requests.findMany({ where: { status: "pending" } });\n',
    );

    const result = scan(tree);
    expect(result.files).not.toContain(path.join(SCOPE, "utils/legacy.mjs"));
    const named = result.violations.filter((violation: any) => violation.file === path.join(SCOPE, "utils/legacy.mjs"));
    expect(named).toHaveLength(1);
    expect(named[0].why).toMatch(/does not read it/);
  });

  it("reads the argument of the call, not the rest of the file", () => {
    const calls = findCalls(
      "x.ts",
      [
        "const a = prisma.withdrawal_requests.findMany({ where: { status: { in: ['pending'] } } });",
        "const b = prisma.withdrawal_requests.count({ where: unfinishedWithdrawalsWhere(id) });",
      ].join("\n"),
    );
    expect(calls.map((call: any) => call.usesBuilder)).toEqual([false, true]);
    expect(calls.map((call: any) => call.line)).toEqual([1, 2]);
  });
});
