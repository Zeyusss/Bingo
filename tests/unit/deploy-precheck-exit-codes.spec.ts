// The pre-checks DEPLOY.md tells a person to run before a build, and the one thing they must agree on:
// a run that could not read the database is not a run that found something.
//
// Each of these answers 0 for "the index will build" and 1 for "here is what blocks it". A read that
// fails used to answer 1 as well - the finding code - so a refused connection or a timeout told the
// reader that rows needed repair, with no rows to show for it, and in one case (the ledger) sent them
// to reconcile money that was never read. The third arm is 2: measured nothing, repair nothing, fix
// the connection and run again.
//
// They are driven as processes rather than imported, because that is the only way to observe the
// property: the code an operator's shell reads. Each runs with a DATABASE_URL that refuses
// immediately, so the case measures the failure arm and nothing else.
const { spawnSync } = require("child_process");
const { readFileSync } = require("fs");
const { join } = require("path");

const REFUSED = "mongodb://127.0.0.1:1/unreachable?directConnection=true&serverSelectionTimeoutMS=500";

// check-deploy-env.js is deliberately not here: it reads environment variables and never opens a
// database, so it has no read that can fail. Its 1 means "these variables are wrong", which is a
// finding, and there is no second state for it to be confused with.
const PRE_CHECKS = [
  "check-open-cases-per-order.mjs",
  "check-ledger-idempotency-duplicates.mjs",
  "check-objectid-columns.mjs",
  "check-shared-payout-references.mjs",
  "check-email-case-duplicates.mjs",
  "order-event-seq-duplicates.js",
];

// The index steps read before they write, and their read fails the same way. They are a separate list
// because their 1 means something different - the index was refused because the rows are there - but
// the same rule holds: a run that could not read has refused nothing and created nothing.
const INDEX_STEPS = ["create-withdrawal-reference-index.mjs", "create-email-normalised-index.mjs"];

describe("a pre-check that cannot read the database", () => {
  it.each(PRE_CHECKS)("%s exits 2, not 1", (script) => {
    const result = spawnSync("node", [join(__dirname, "../../scripts", script)], {
      encoding: "utf8",
      timeout: 30000,
      env: { ...process.env, DATABASE_URL: REFUSED, ALLOW_UNSUPPORTED_NODE: "1" },
    });
    // 2 and not 1: the difference is the whole point. A 1 here would tell the reader that rows were
    // found, and the output has none to show.
    expect(result.status).toBe(2);
    expect(result.stderr).not.toContain("found");
  }, 30000);

  it("says the same thing in words, so a reader knows they measured nothing", () => {
    for (const script of PRE_CHECKS) {
      const source = readFileSync(join(__dirname, "../../scripts", script), "utf8");
      // Every one of them carries the sentence, not only the code: a bare 2 in a runbook is a
      // number a person has to go and look up.
      expect(source).toMatch(/could not (read|be read|run)/);
      expect(source).toMatch(/nothing was measured|could not be read|measured nothing/);
    }
  });

  it("refuses an unreadable aggregate answer in the rail check, which a connection failure cannot reach", () => {
    // A refused connection throws before any reply arrives, so the spawn cases above cannot reach this
    // arm: it needs a database that answers with something malformed. It is asserted from the source
    // and named as such rather than counted as driven - `?? []` here read a database it never read as
    // a collection with nothing to repair, which is the same defect as the exit code, one level in.
    const source = readFileSync(join(__dirname, "../../scripts/check-shared-payout-references.mjs"), "utf8");
    expect(source).toMatch(/answer\?\.ok !== 1 \|\| !Array\.isArray\(batch\)/);
    expect(source).not.toMatch(/groups = answer\?\.cursor\?\.firstBatch \?\? \[\]/);
  });

  it.each(INDEX_STEPS)("%s also exits 2 when it cannot read", (script) => {
    const result = spawnSync("node", [join(__dirname, "../../scripts", script)], {
      encoding: "utf8",
      timeout: 30000,
      env: { ...process.env, DATABASE_URL: REFUSED, ALLOW_UNSUPPORTED_NODE: "1" },
    });
    expect(result.status).toBe(2);
  }, 30000);

  it("refuses an unreadable aggregate reply in both index steps", () => {
    // `?? []` in either of these reported a database the run never read as a collection with nothing
    // blocking, and the named rows are the whole reason the aggregate is in the script. A refused
    // connection throws before any reply, so these arms are asserted from the source and named as
    // source assertions rather than counted as driven.
    for (const script of INDEX_STEPS) {
      const source = readFileSync(join(__dirname, "../../scripts", script), "utf8");
      expect(source).toMatch(/answer\?\.ok !== 1 \|\| !Array\.isArray\(batch\)/);
      expect(source).not.toMatch(/return answer\?\.cursor\?\.firstBatch \?\? \[\]/);
    }
  });

  it("keeps a finding a finding when the rows under it cannot be listed", () => {
    // The finding is the key or the column and its count; the rows are the detail. A read that fails
    // while listing used to throw out of the finding path into the exit-2 arm, whose message says
    // nothing was measured over a run that measured this. The code stays 1 and the sentence says what
    // failed, so both scripts carry the try/catch and the hand-read filter.
    for (const [script, filter] of [
      ["check-ledger-idempotency-duplicates.mjs", /read them by hand with this filter: idempotencyKey/],
      ["check-objectid-columns.mjs", /read them by hand with this filter: \$\{column\}/],
    ] as Array<[string, RegExp]>) {
      const source = readFileSync(join(__dirname, "../../scripts", script), "utf8");
      expect(source).toMatch(/the rows could not be listed/);
      expect(source).toMatch(filter);
    }
  });

  it("leaves the open-case check one error arm, not two", () => {
    // #2105 left a `run()` wrapper in this file that nothing called: the CLI path had already moved
    // onto main() and its own catch, so the file carried a second, dead failure arm. Nothing pinned
    // that, which is why it survived a review and a mutation. One arm, and it is the one main() has.
    const source = readFileSync(join(__dirname, "../../scripts/check-open-cases-per-order.mjs"), "utf8");
    expect(source).not.toMatch(/const run = async/);
    expect(source).toMatch(/main\(\)\n {2}\.then/);
  });

  it("keeps the finding arm at 1 in every one of them", () => {
    for (const script of PRE_CHECKS) {
      const source = readFileSync(join(__dirname, "../../scripts", script), "utf8");
      expect(source).toMatch(/return 1;|exit\(1\)/);
    }
  });
});
