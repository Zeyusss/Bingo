// The freeze read guard is proved by fixtures, not by the repo it reads.
//
// Row 1133 shipped a widened predicate that was inert because the read in front of it
// asked for `pending` or `approved` only. A predicate test cannot see that: it feeds the
// predicate a row the query would never return. These trees are the three shapes the guard
// has to get right, and they carry a .txt suffix so the real scan never reads them.
import fs from "fs";
import os from "os";
import path from "path";

const { scan, findCalls, SCOPE, HELPER_NAMES } = require("../../scripts/check-withdrawal-freeze-read");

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
    // #1334 moved the per-recipient caps sum into apps/order-service/src/utils, where a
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
  // stays green at 10 exempt against 10 declared. Both shapes below are the ones the reviewer ran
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

  // The two shapes the money reads are written in now, and neither was visible to the first
  // version of this guard's regex. `aggregateRaw` carries the either-type match and names its rows
  // in a pipeline's `$match`; the six sites call the shared reader instead of touching the
  // collection. A guard that saw neither reported clean while six entries declared an exemption over
  // a read it could not find - every one of them covering zero - which is the silent shrink this
  // whole row is about, one level up from the status set.
  it("reads a pipeline's $match as the where, because the either-type read has no where", () => {
    const calls = findCalls(
      "x.ts",
      'prisma.withdrawal_requests.aggregateRaw({ pipeline: [{ $match: { shopId: orderIdEitherType(shopId), status: { $in: [...COUNTED_TOWARD_CAPS] } } }, { $project: { amountMinor: 1 } }] })',
    ) as Array<{ operation: string; filtersStatus: boolean; status: string; usesBuilder: boolean }>;
    expect(calls).toHaveLength(1);
    expect(calls[0].operation).toBe("aggregateRaw");
    expect(calls[0].filtersStatus).toBe(true);
    expect(calls[0].usesBuilder).toBe(false);
    expect(calls[0].status).toBe("status: { $in: [...COUNTED_TOWARD_CAPS] } }");
  });

  it("sees a call to the shared reader as a read, keyed by the helper and the status set it passes", () => {
    // The helper is the only place the pipeline is written, so the call site is the read: keyed by
    // the helper's name and the set the call passes, which is what an entry can say something true
    // about. The other two helpers take no status set and stay out of scope, like a read by id.
    const calls = findCalls(
      "x.ts",
      [
        "const rows = await pendingRequestRowsFor(client, shopId, COUNTED_TOWARD_CAPS);",
        "const history = await requestHistoryFor(client, shopId, 50);",
        "const rival = await rivalRequestFor(client, shopId, reference, requestId);",
      ].join("\n"),
    ) as Array<{ operation: string; filtersStatus: boolean; status: string }>;
    expect(calls.map((call) => call.operation)).toEqual([
      "pendingRequestRowsFor",
      "requestHistoryFor",
      "rivalRequestFor",
    ]);
    expect(calls.map((call) => call.filtersStatus)).toEqual([true, false, false]);
    expect(calls[0].status).toBe("statuses: COUNTED_TOWARD_CAPS");
    expect(calls[1].status).toBe("");
  });

  it("reds when an exempt site writes its own pipeline instead of asking the shared reader", () => {
    // The defect this re-key exists to prevent: the entry goes on declaring one exempt read, the
    // site stops matching it, and a pipeline read the entry says nothing about sits where it used
    // to be. Both halves are asserted, because either alone passes on a run that has lost a read.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "withdrawal-freeze-pipeline-"));
    const file = `${SCOPE}/utils/scratch-pipeline.ts`;
    fs.mkdirSync(path.join(root, path.dirname(file)), { recursive: true });
    const helperCall =
      "  const rows = await pendingRequestRowsFor(client, shopId, COUNTED_TOWARD_CAPS);\n  return rows;\n";
    const ownPipeline =
      "  const rows = await client.withdrawal_requests.aggregateRaw({ pipeline: [{ $match: { status: { $in: [...COUNTED_TOWARD_CAPS] } } }] });\n  return rows;\n";
    const source = (body: string) =>
      `export const pendingMinorFor = async (client: any, shopId: string) => {\n${body}};\n`;
    const entry = [
      {
        file,
        fn: "pendingMinorFor",
        operation: "pendingRequestRowsFor",
        status: "statuses: COUNTED_TOWARD_CAPS",
        exempts: 1,
        reason: "the read this case is about",
      },
    ];

    fs.writeFileSync(path.join(root, file), source(helperCall));
    expect(scan(root, entry).violations).toEqual([]);

    fs.writeFileSync(path.join(root, file), source(ownPipeline));
    const result = scan(root, entry);
    expect(result.violations.some((violation: any) => /covers 0/.test(violation.why))).toBe(true);
    expect(
      result.violations.some((violation: any) => /reads withdrawal_requests\.aggregateRaw/.test(violation.why)),
    ).toBe(true);
  });

  // The two answers a guard that goes green on a shape it was never taught has to give: a call it
  // cannot read is a violation, and a call whose status set is not the one an entry names does not
  // inherit that entry. Both are measured here rather than left to the day someone spreads the
  // statuses, which is the day this would have gone quiet.
  it("fails closed on a helper call whose status set it cannot read", () => {
    const calls = findCalls(
      "x.ts",
      [
        "await pendingRequestRowsFor(client, shopId);",
        "await pendingRequestRowsFor(client, shopId, someStatuses);",
        "await pendingRequestRowsFor(client, shopId, COUNTED_TOWARD_CAPS);",
      ].join("\n"),
    ) as Array<{ status: string; filtersStatus: boolean }>;

    // No status argument: keyed as unreadable, so it needs an entry that says so rather than
    // filing as a read by id and passing.
    expect(calls[0].filtersStatus).toBe(true);
    expect(calls[0].status).toBe("statuses: (no status argument to read)");
    // An identifier is keyed as the identifier. It does not match an entry that names a set, so a
    // site that starts passing something else reds instead of inheriting the exemption.
    expect(calls[1].status).toBe("statuses: someStatuses");
    expect(calls[2].status).toBe("statuses: COUNTED_TOWARD_CAPS");

    // And the whole run, on a tree whose only read is the unreadable call: an entry for the set the
    // six real entries name does not cover it, and both halves of that red are asserted.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "withdrawal-freeze-unreadable-"));
    const file = `${SCOPE}/utils/scratch-args.ts`;
    fs.mkdirSync(path.join(root, path.dirname(file)), { recursive: true });
    fs.writeFileSync(
      path.join(root, file),
      "export const pendingMinorFor = async (client: any, shopId: string) => {\n  const rows = await pendingRequestRowsFor(client, shopId);\n  return rows;\n};\n",
    );
    const result = scan(root, [
      {
        file,
        fn: "pendingMinorFor",
        operation: "pendingRequestRowsFor",
        status: "statuses: COUNTED_TOWARD_CAPS",
        exempts: 1,
        reason: "the set this call used to pass",
      },
    ]);
    expect(result.violations.some((violation: any) => /covers 0/.test(violation.why))).toBe(true);
    expect(
      result.violations.some((violation: any) => /reads withdrawal_requests\.pendingRequestRowsFor/.test(violation.why)),
    ).toBe(true);
  });

  // The reader's own entry is counted like every other: a second pipeline read at the top level of
  // that module makes it cover two and the run reds, which is what "declared, not blanket" means
  // for an entry that keys a file the guard would otherwise trust by name.
  it("counts the reader's own entry in both directions", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "withdrawal-freeze-reader-"));
    const file = `${SCOPE}/utils/withdrawal-request-rows.ts`;
    fs.mkdirSync(path.join(root, path.dirname(file)), { recursive: true });
    const one = [
      "export const pendingRows = async (client: any, shopId: string) =>",
      "  client.withdrawal_requests.aggregateRaw({ pipeline: [{ $match: { shopId, status: { $in: [...statuses] } } }] });",
      "",
    ].join("\n");
    fs.writeFileSync(path.join(root, file), one);
    expect(scan(root).violations).toEqual([]);

    fs.writeFileSync(path.join(root, file), `${one}${one.replace("pendingRows", "pendingRowsAgain")}`);
    expect(scan(root).violations.some((violation: any) => /covers 2/.test(violation.why))).toBe(true);
  });

  // The disclosed limit, pinned as a limit rather than as a guarantee. HELPER is a fixed list of the
  // three entry points that module exports today, so a fourth one added to it is invisible here: its
  // call sites classify as no read at all and a run over a tree that used it stays green. This case
  // exists so that silence is a recorded fact with a test behind it. It does not fail when a fourth
  // entry point arrives - that is the point - so the person adding one has to add it to HELPER
  // deliberately, and the title says what happens if they do not. Closing it is not a wider regex: the
  // guard would have to know which calls into that module return withdrawal rows.
  it("catches a fourth caps-summing entry point without being told its name", () => {
    // Measured, not assumed: the module's own pipeline sits inside the walked directory, so a new
    // caps reader there is caught whether or not the helper list names it - as an exemption covering
    // two when its status clause reads like the declared one, and as an unlisted read when it does
    // not. This is the fact the register's sentence has to state, and the case reds the day someone
    // teaches the walk to skip that module's own read.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "withdrawal-freeze-fourth-"));
    const file = `${SCOPE}/utils/withdrawal-request-rows.ts`;
    fs.mkdirSync(path.join(root, path.dirname(file)), { recursive: true });
    const base = [
      "export const pendingRows = async (client: any, shopId: string) =>",
      "  client.withdrawal_requests.aggregateRaw({ pipeline: [{ $match: { shopId, status: { $in: [...statuses] } } }] });",
      "",
    ].join("\n");
    const sameClause = [
      "export const pendingRowsByStatus = async (client: any, shopId: string, statuses: string[]) =>",
      "  client.withdrawal_requests.aggregateRaw({ pipeline: [{ $match: { shopId, status: { $in: [...statuses] } } }] });",
      "",
    ].join("\n");
    const otherClause = [
      "export const pendingRowsOpenOnly = async (client: any, shopId: string) =>",
      '  client.withdrawal_requests.aggregateRaw({ pipeline: [{ $match: { shopId, status: { $in: ["pending"] } } }] });',
      "",
    ].join("\n");

    // The names the walk reads are the three entry points; neither new reader is among them.
    expect(HELPER_NAMES).not.toContain("pendingRowsByStatus");
    expect(HELPER_NAMES).not.toContain("pendingRowsOpenOnly");

    fs.writeFileSync(path.join(root, file), `${base}${sameClause}`);
    expect(
      scan(root).violations.some((violation: any) => /covers 2/.test(violation.why)),
    ).toBe(true);

    fs.writeFileSync(path.join(root, file), `${base}${otherClause}`);
    expect(
      scan(root).violations.some((violation: any) =>
        /reads withdrawal_requests\.aggregateRaw with a status filter/.test(violation.why),
      ),
    ).toBe(true);
  });

  it("stays silent on a fourth by-id entry point, which is the residual blindness and not a guarantee", () => {
    // The one shape the guard does not police: a reader that asks what one row is has no status set
    // to get wrong, so it is out of scope by design, and a by-id entry point added to that module is
    // invisible here. Pinned so the limit is a recorded fact rather than an assumption, and titled
    // so nobody reads the silence as coverage.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "withdrawal-freeze-byid-"));
    const file = `${SCOPE}/utils/withdrawal-request-rows.ts`;
    fs.mkdirSync(path.join(root, path.dirname(file)), { recursive: true });
    fs.writeFileSync(
      path.join(root, file),
      [
        "export const pendingRows = async (client: any, shopId: string) =>",
        "  client.withdrawal_requests.aggregateRaw({ pipeline: [{ $match: { shopId, status: { $in: [...statuses] } } }] });",
        "",
        "export const pendingRowById = async (client: any, id: string) =>",
        "  client.withdrawal_requests.aggregateRaw({ pipeline: [{ $match: { _id: { $oid: id } } }] });",
        "",
      ].join("\n"),
    );
    expect(HELPER_NAMES).not.toContain("pendingRowById");
    expect(scan(root).violations).toEqual([]);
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
