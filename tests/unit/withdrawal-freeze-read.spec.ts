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
    const tree = materialise("inline");
    const [call] = scan(tree).calls;
    const result = scan(tree, [
      {
        file: call.file,
        fn: call.fn,
        operation: call.operation,
        status: call.status,
        exempts: 2,
        reason: "declared twice by mistake",
      },
    ]);
    expect(
      result.violations.some((violation: any) => /declares 2 exempt read\(s\) and covers 1/.test(violation.why)),
    ).toBe(true);
  });

  // The re-key, both directions, because both are the claim. An entry used to name a line,
  // so any cut that inserted lines above an exempted read left the entry pointing at nothing:
  // #1773, #1777 and #1805 each went red on a manifest nobody had touched. The key now names
  // the read - file, enclosing function, operation, status clause - so a line that moves keeps
  // matching and a read that is replaced stops. If the second case stops failing, the key is
  // positional again in disguise and the whole change is decoration.
  describe("an entry keys the read, not the position that used to hold it", () => {
    const READ =
      '  const rows = await client.withdrawal_requests.findMany({ where: { shopId, status: { in: [...COUNTED_TOWARD_CAPS] } } });';
    const source = (body: string) =>
      `export const pendingMinorFor = async (client: any, shopId: string) => {\n${body}\n  return rows;\n};\n`;
    const tree = (body: string) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "withdrawal-freeze-key-"));
      const file = `${SCOPE}/utils/scratch.ts`;
      fs.mkdirSync(path.join(root, path.dirname(file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), source(body));
      return { root, file };
    };
    const entry = (file: string) => [
      {
        file,
        fn: "pendingMinorFor",
        operation: "findMany",
        status: "status: { in: [...COUNTED_TOWARD_CAPS] } }",
        exempts: 1,
        reason: "the read this case is about",
      },
    ];

    it("keeps matching when lines are inserted above the read", () => {
      const { root, file } = tree(READ);
      expect(scan(root, entry(file)).violations).toEqual([]);

      // The shape of every cut that paid for the old key: an import, a comment and a field
      // above the read, and nothing about the read itself changed.
      fs.writeFileSync(
        path.join(root, file),
        source(`// an import would sit here\n// and a comment\n// and a field\n${READ}`),
      );
      expect(scan(root, entry(file)).violations).toEqual([]);
    });

    it("stops matching when the operation changes on the same line", () => {
      // findMany and count ask different questions of the same rows, and an entry's reason is
      // written about one of them. The operation is part of the key for that reason.
      const { root, file } = tree(READ);
      fs.writeFileSync(
        path.join(root, file),
        source(READ.replace("withdrawal_requests.findMany(", "withdrawal_requests.count(")),
      );

      expect(scan(root, entry(file)).violations.some((violation: any) => /covers 0/.test(violation.why))).toBe(
        true,
      );
    });

    it("stops matching when the same read appears in another file", () => {
      // An entry is about one read in one place: the same function name, operation and status
      // clause in a different file is a different read, and a key that ignored the file would
      // let one exemption cover both.
      const { root, file } = tree(READ);
      const other = `${SCOPE}/utils/scratch-copy.ts`;
      fs.writeFileSync(path.join(root, other), source(READ));

      const result = scan(root, entry(file));
      expect(result.violations.some((violation: any) => /cannot see a state nobody has classified/.test(violation.why))).toBe(true);
      expect(result.violations.some((violation: any) => /covers 1/.test(violation.why))).toBe(false);
    });

    it("stops matching when the read moves into another function", () => {
      // The other half of "names the read": a read that is cut out of one function and
      // pasted into another is not the same read, even with the same status clause, because
      // the entry's reason is about what that function does with the rows.
      const { root, file } = tree(READ);
      fs.writeFileSync(
        path.join(root, file),
        source(READ).replace("export const pendingMinorFor", "export const pendingMinorForRenamed"),
      );

      expect(scan(root, entry(file)).violations.some((violation: any) => /covers 0/.test(violation.why))).toBe(
        true,
      );
    });

    it("stops matching when the read is replaced on the same line", () => {
      const { root, file } = tree(READ);
      fs.writeFileSync(
        path.join(root, file),
        source(READ.replace('status: { in: [...COUNTED_TOWARD_CAPS] }', 'status: { in: ["pending"] }')),
      );

      const result = scan(root, entry(file));
      expect(result.violations.some((violation: any) => /covers 0/.test(violation.why))).toBe(true);
      expect(
        result.violations.some((violation: any) =>
          /cannot see a state nobody has classified/.test(violation.why),
        ),
      ).toBe(true);
    });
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

  // The limit money reviewer 2 found while attesting #1444 at tree 79c54f91, pinned so the shape is
  // visible before someone writes it rather than after.
  //
  // The classifier answers "does this read filter on status" by looking for the literal word
  // `status` in the where text. A where that is an identifier carries no such word, so a read
  // written as `where: openWhere` - or as a spread of one - classifies as a read by id and the run
  // stays green at 9 exempt against 9 declared. Both shapes below are the ones the reviewer ran
  // against the guard; the third read is the inline question they are equivalent to, and it is in
  // this case so the difference reads as the classifier's, not the fixture's.
  //
  // This case is meant to go red when the guard learns to follow the variable: closing it means
  // resolving the identifier to its declaration, which is a different kind of check rather than a
  // wider regex, and whoever writes it should replace this case with the one that then holds. The
  // day it reds is the day the limit is gone.
  it("classifies a status filter passed as a variable as a read by id, which is the limit it cannot see past", () => {
    // The script is plain JS, so the shape is named here rather than inferred: the three fields this
    // case reads, and no `any` to get them.
    const calls = findCalls(
      "x.ts",
      [
        "prisma.withdrawal_requests.findMany({ where: openWhere })",
        "prisma.withdrawal_requests.findMany({ where: { ...openWhere } })",
        'prisma.withdrawal_requests.findMany({ where: { shopId, status: { in: ["pending", "approved"] } } })',
      ].join("\n"),
    ) as Array<{ filtersStatus: boolean; usesBuilder: boolean; status: string }>;

    expect(calls.map((call) => call.filtersStatus)).toEqual([false, false, true]);
    expect(calls.map((call) => call.usesBuilder)).toEqual([false, false, false]);
    // No status clause is extracted either, which is why the shape cannot be declared in an entry
    // even by hand: the key's status part is empty, so an entry written for it would match every
    // other variable where in the file.
    expect(calls[0].status).toBe("");
    expect(calls[1].status).toBe("");
    expect(calls[2].status).toBe('status: { in: ["pending", "approved"] } }');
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
