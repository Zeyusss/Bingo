// The shared-payout-reference check's arms, driven through the shared Prisma stub.
//
// The check is the gate that has to exit 0 before the withdrawal-reference index is built, and its
// answers are three: nothing to report (the collection was never written, or no shop carries one
// reference on two requests), a list of the groups that would block the build, and "could not read"
// - which is not a clean answer. Only the last one was ever reached, by a spawn against a refusing
// DATABASE_URL.
//
// The stub answers `$runCommandRaw` from a scripted scenario, which is all this script's read needs.
// The rows it prints under each group come from `prisma.withdrawal_requests.findMany`, a typed
// delegate the stub does not model: that call fails, the script's own handler says so and carries
// on to exit 1. The group line and the exit code are the behaviour under test here; the row listing
// is not asserted, because a case for it would be pinning the stub's refusal rather than the
// script's behaviour.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const ROOT = path.join(__dirname, "../..");
const REGISTER = path.join(ROOT, "tests/unit/stubs/prisma-register.mjs");
const SCRIPT = "scripts/check-shared-payout-references.mjs";

const runCheck = (scenario: unknown) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shared-payout-"));
  const file = path.join(dir, "scenario.json");
  fs.writeFileSync(file, JSON.stringify(scenario));
  return spawnSync(process.execPath, ["--import", REGISTER, SCRIPT], {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, PRISMA_STUB_SCENARIO: file },
  });
};

const oneGroup = {
  _id: { shopId: { $oid: "5f0000000000000000000001" }, payoutReference: "RAIL-1" },
  n: 2,
};

describe("the shared payout reference check", () => {
  it("answers 0 when the collection has never been written", () => {
    // A collection with no rows has no indexes to list and no groups to report, and the aggregate
    // says so rather than answering empty: the script has to read that as "nothing to block", not
    // as a read it could not do.
    const result = runCheck({
      withdrawal_requests: { aggregate: { error: "ns does not exist: bingo.withdrawal_requests" } },
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("withdrawal_requests has never been written; the index will build.");
  });

  it("answers 0 when no shop carries one reference on two requests", () => {
    const result = runCheck({
      withdrawal_requests: { aggregate: { ok: 1, cursor: { firstBatch: [] } } },
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("No shop carries one rail reference on two requests; the index will build.");
  });

  it("answers 1 and names the shop and the reference when a group would block the build", () => {
    // The group is what this run exists to print: a person told only "there are duplicates" has to
    // run another query to find them.
    const result = runCheck({
      withdrawal_requests: { aggregate: { ok: 1, cursor: { firstBatch: [oneGroup] } } },
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("SHARED RAIL-1 on shop 5f0000000000000000000001 (2 requests):");
    // The script's own sentence, not the stub's: a group must never print with no rows and no
    // explanation. The parenthetical after it is the stub's refusal and is deliberately not
    // asserted - it would pin the instrument. Without this line an edit that dropped the sentence
    // would leave the case green, which is the silent-swallow shape.
    expect(result.stdout).toContain("the rows could not be read");
    expect(result.stdout).toContain("Each group is one transfer recorded on two requests.");
  });

  it("answers 2, not 0, when the aggregate replies with a shape it cannot read", () => {
    // An unreadable answer is not an empty one: the script's own comment says `?? []` here reported
    // a database it never read as a collection with nothing to repair.
    const result = runCheck({ withdrawal_requests: { aggregate: { ok: 0 } } });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("could not read the database");
    expect(result.stderr).toContain("did not answer with { cursor: { firstBatch: [] }, ok: 1 }");
  });
});
