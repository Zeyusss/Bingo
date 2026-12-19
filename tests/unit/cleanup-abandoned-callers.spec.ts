// Row 243. The comment on the stamp lock says a stamped order can reach the
// daily cleanup only through the payment intent pointer the sweep deliberately
// preserves. That is an assertion about the whole codebase, and nothing held it:
// a second caller of cleanupAbandonedOrders - a route, another job, an admin
// action - would make it false without any test going red.
//
// Two things are pinned here, because together they are the sentence:
//   1. the daily cron is the only production route into cleanupAbandonedOrders;
//   2. every write that drops the intent pointer carries the stamp guard, which
//      is what leaves the pointer on a stamped order for the cleanup's
//      `unset(paymentIntentId)` filter to skip it by.
// The delete's own filter is already pinned behaviourally in
// order-lifecycle-abandon-order.spec.ts ("never soft-deletes an abandoned order
// that still carries a payment intent"), so it is not repeated here.
//
// The shapes below are deliberately not text matches of the current lines: a
// cron hour change, a rename, a reformat or a second clear written in a
// different style must not pass, and must not fail for the wrong reason either.
// The one name that is matched is the stamp guard's, and it is read from its own
// declaration in the job file rather than written in here, so renaming the helper
// moves the check with it.
const { readFileSync, readdirSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } = require("node:fs");
const { join, relative } = require("node:path");
const { tmpdir } = require("node:os");

const root = join(__dirname, "../..");
const JOB = "apps/order-service/src/jobs/order-lifecycle.job.ts";

// Build output is not source. `nx build` leaves a dist/ beside each service, and
// apps/order-service/dist/main.js is a bundle of the job module itself: walking
// it made this spec fail on a tree that had merely been built, which is a
// pipeline that worked reporting a second caller that does not exist. Same for
// the other output directories a build, a dev server or a coverage run leaves.
const NOT_SOURCE = new Set(["node_modules", "dist", "build", ".next", "coverage", "out"]);

const walk = (dir: string, out: string[] = []): string[] => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (NOT_SOURCE.has(entry.name) || entry.name.startsWith(".")) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.(ts|tsx|js|mjs)$/.test(entry.name)) out.push(full);
  }
  return out;
};

const sourceFiles = () =>
  [...walk(join(root, "apps")), ...walk(join(root, "packages"))].map((file) => relative(root, file));

const filesMentioning = (symbol: string) =>
  sourceFiles().filter((file) => readFileSync(join(root, file), "utf8").includes(symbol));

const jobSource = () => readFileSync(join(root, JOB), "utf8");

// Any way this module can be pulled in: a static import (named or bare), a
// require, or a dynamic import() - the last one being how a caller could reach
// the job without an import statement at the top of the file.
const importsJobModule = (text: string) =>
  /import\s+(?:[^;]*?from\s+)?['"][^'"]*jobs\/order-lifecycle\.job['"]/.test(text) ||
  /require\(\s*['"][^'"]*jobs\/order-lifecycle\.job['"]\s*\)/.test(text) ||
  /import\(\s*['"][^'"]*jobs\/order-lifecycle\.job['"]\s*\)/.test(text);

describe("cleanupAbandonedOrders has one route in", () => {
  it("is named nowhere in production code except the job file that registers it", () => {
    // A new caller - a route, an admin action, another job - makes the stamp
    // comment false, so it has to fail here rather than be discovered later.
    expect(filesMentioning("cleanupAbandonedOrders")).toEqual([JOB]);
  });

  it("is reached by exactly one registration, the daily cron", () => {
    // Shape, not the current line: the name, a cron expression and a tracked
    // handler are what make it the route in. The hour is not the point.
    const registrations = [
      ...jobSource().matchAll(
        /scheduleJob\(\s*['"]([^'"]+)['"]\s*,\s*['"]([^'"]+)['"]\s*,\s*trackedRun\(\s*['"]([^'"]+)['"]\s*,\s*cleanupAbandonedOrders\s*\)/g,
      ),
    ];
    expect(registrations).toHaveLength(1);
    const [, name, schedule, trackedId] = registrations[0];
    expect(name).toBe("order-cleanup-abandoned");
    // Five cron fields: any schedule, as long as there is one.
    expect(schedule.trim().split(/\s+/)).toHaveLength(5);
    expect(trackedId.length).toBeGreaterThan(0);
    // Nothing calls it directly inside the module either.
    expect(jobSource().match(/cleanupAbandonedOrders\(\)/g) ?? []).toHaveLength(0);
  });

  it("is imported only for its side effects, so no other module can call it", () => {
    // main.ts imports the module to register the crons; a named import, a
    // require or a dynamic import would bind the function and be a second route.
    const importers = sourceFiles().filter(
      (file) => file !== JOB && importsJobModule(readFileSync(join(root, file), "utf8")),
    );
    expect(importers).toEqual(["apps/order-service/src/main.ts"]);
    const main = readFileSync(join(root, "apps/order-service/src/main.ts"), "utf8");
    // And that one import binds nothing: it is the bare form.
    expect(main).toMatch(/^\s*import\s+['"][^'"]*jobs\/order-lifecycle\.job['"];?\s*$/m);
  });
});

describe("the pointer the cleanup relies on is preserved on a stamped order", () => {
  // Every place the pointer is dropped, anywhere in production code - not only in
  // the job file. A clear added to payment.ts or orders.ts tomorrow is the second
  // route this spec exists to catch, so the scan is the same one the callers half
  // uses. The scope is the nearest preceding write call, not a fixed window
  // before the match: a second clear written shortly after a guarded one would
  // otherwise find the first statement's guard and pass as guarded itself.
  const WRITE_CALLS = ["updateMany(", ".update(", "$runCommandRaw("];

  // The literal is a clear only when it is a clause whose value is null. Two things end with the
  // same characters and are not one:
  //
  //  - a ternary's else arm, `paymentIntentId: <cond> ? x : null`, which is a value being built,
  //    not a pointer being dropped. Four of those live in settled-refund-movement.ts, where the
  //    field is a movement's payment, and reading them as clears reported four unguarded pointer
  //    writes that do not exist. A question mark between the property name and the null - not the
  //    optional-chain `?.` and not the nullish `??` - is what says the null is a ternary's arm.
  //  - a movement entry inside a `refundSettledMovements` push, where the same field name means
  //    the payment the money moved on. That is a different column on a different record, and the
  //    reconciliation pointer this scan is about is the order's own.
  const ternaryArm = (source: string, at: number) => {
    // From the start of this property's own expression, so a `?` that opens the ternary is in
    // the window even though the match lands on the last mention of the field name (the one the
    // ternary returns). `?.` and `??` are not questions and are stripped first.
    const start = Math.max(
      source.lastIndexOf("{", at),
      source.lastIndexOf(",", at),
      source.lastIndexOf(";", at),
      source.lastIndexOf("}", at),
    );
    const window = source.slice(Math.max(0, start), at).replace(/\?\?|\?\./g, "");
    return window.includes("?");
  };

  // A movement entry is an ARRAY being pushed to, and the bracket is the whole of the evidence
  // for it. `push:` alone is not: `push: entries` is a variable, and a pointer clear written
  // after it in the same statement was read as a movement value and skipped - a real clear the
  // scan never saw. The unclosed bracket is what makes the exemption true: the clear has to sit
  // inside the array the push opens, before that array closes.
  const insideMovementEntry = (source: string, at: number) => {
    const listAt = source.lastIndexOf("refundSettledMovements", at);
    if (listAt === -1) return false;
    const between = source.slice(listAt, at);
    return /push:\s*\[/.test(between) && !between.includes("]");
  };

  /** Every clause in one source text that drops the pointer, scoped to the write it sits in. */
  const clearsIn = (source: string) =>
    [...source.matchAll(/paymentIntentId\s*:\s*null/g)].flatMap((match) => {
      const at = match.index ?? 0;
      if (ternaryArm(source, at)) return [];
      if (insideMovementEntry(source, at)) return [];
      const before = source.slice(0, at);
      const statementStart = Math.max(...WRITE_CALLS.map((call) => before.lastIndexOf(call)));
      return [
        {
          at,
          // No write call before it: nothing to scope to, so it is not treated as
          // guarded. A clear in a write style this list does not name still fails the
          // case rather than slipping through it.
          statement: statementStart === -1 ? "" : source.slice(statementStart, at),
        },
      ];
    });

  const pointerClears = () =>
    sourceFiles().flatMap((file) => {
      const source = readFileSync(join(root, file), "utf8");
      return clearsIn(source).map((clear) => ({ file, ...clear }));
    });

  // The guard's name is read from its own declaration rather than written into
  // this file, so renaming the helper does not turn this red for the wrong
  // reason. An inline unset of the same field counts as the guard too.
  const guardNames = () => {
    const declaration = jobSource().match(
      /const\s+(\w+)\s*=\s*\(\)\s*=>\s*unset\(\s*['"]needsReconciliationAt['"]\s*\)/,
    );
    return [
      declaration?.[1],
      "unset('needsReconciliationAt')",
      'unset("needsReconciliationAt")',
    ].filter(Boolean) as string[];
  };

  it("has the stamp guard as a named helper, so this is not vacuous", () => {
    expect(guardNames()[0]).toBeTruthy();
  });

  it("drops the pointer at least once, so this is not vacuously true", () => {
    expect(pointerClears().length).toBeGreaterThan(0);
  });

  it("reads a clause as a clear, and a ternary's arm or a movement entry as neither", () => {
    // The three shapes, on text rather than on the tree, so a later edit to the matcher has to
    // keep all three right. Without the first the scan is blind; with the second or third it
    // reports writes that drop no pointer, which is how it came to red on a file that only
    // builds movement values.
    expect(clearsIn(`await tx.orders.updateMany({ where: { id }, data: { paymentIntentId: null } });`)).toHaveLength(1);
    expect(
      clearsIn(
        `const m = {\n  paymentIntentId:\n    typeof input.paymentIntentId === "string" && input.paymentIntentId.length > 0\n      ? input.paymentIntentId\n      : null,\n};`,
      ),
    ).toHaveLength(0);
    expect(
      clearsIn(`data: { refundSettledMovements: { push: [{ paymentIntentId: null }] } },`),
    ).toHaveLength(0);
    // And a push by variable is not a movement entry. `push: entries` opens no array, so the
    // clear after it is a pointer clear in a write that has to carry the guard - the exemption
    // read the word `push:` and skipped it, which is a real clear the scan never saw.
    //
    // A case rather than a repair because no file writes the shape: every `refundSettledMovements`
    // write in apps/ and packages/ pushes a literal array (`push: [movement]` in
    // order-refund-record.ts and settle-pending-refund.ts, and a multi-line literal in cases.ts).
    // That is the fact a green real-tree assertion cannot establish on its own - it would stay
    // green on a variable push whose clear already carried the guard - so it was read.
    expect(
      clearsIn(`data: { refundSettledMovements: { push: entries }, paymentIntentId: null },`),
    ).toHaveLength(1);
    // A multi-line clause is still a clause: the null follows the property, not a condition.
    expect(clearsIn(`data: {\n  paymentIntentId:\n    null,\n},`)).toHaveLength(1);
  });

  it("carries the stamp guard on every write that clears the pointer, in any file", () => {
    // Inverted on purpose: not "there is exactly one clear, and it is guarded",
    // but "no clear anywhere is unguarded". A second clear written in a
    // different style, or in a file this spec does not own, fails the moment it
    // appears without the guard.
    const names = guardNames();
    for (const clear of pointerClears()) {
      const guarded = names.some((name) => clear.statement.includes(name));
      expect({ file: clear.file, guarded }).toEqual({ file: clear.file, guarded: true });
    }
  });
});

describe("the walk reads source, not build output", () => {
  // The failure this pins: with apps/order-service/dist present, the bundle at
  // dist/main.js carries the job module's text, so every "named nowhere except
  // the job file" check in this file failed on a built tree - twice reproduced.
  it("skips dist, build, coverage, out and .next", () => {
    const tree = mkdtempSync(join(tmpdir(), "cleanup-walk-"));
    try {
      for (const dir of ["dist", "build", "coverage", "out", ".next"]) {
        mkdirSync(join(tree, dir), { recursive: true });
        writeFileSync(join(tree, dir, "main.js"), "cleanupAbandonedOrders");
      }
      mkdirSync(join(tree, "src"), { recursive: true });
      writeFileSync(join(tree, "src", "real.ts"), "export {}");
      writeFileSync(join(tree, "notes.md"), "cleanupAbandonedOrders");

      const found = walk(tree).map((file: string) => relative(tree, file));

      expect(found).toEqual([join("src", "real.ts")]);
    } finally {
      rmSync(tree, { recursive: true, force: true });
    }
  });
});
