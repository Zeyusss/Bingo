// The withdrawal-reference index step's arms, driven through the shared Prisma stub.
//
// The step is the one deploy command that builds a partial unique index Prisma cannot declare, and
// its four outcomes are four different instructions: already present, refused because rows share a
// reference, refused because an old index of another name holds the key, and "the create said ok
// but the index is not there". Only the last two were ever reached, and only as source text.
//
// The stub answers `$runCommandRaw` from a scripted scenario, so each arm is a scenario rather than
// a database. It answers one command one way for the whole run, which is why the successful create
// (the reply `ok`, then a second `listIndexes` that finds the index) is not here: that arm needs the
// same command to answer twice differently. It is covered where the decision lives, in
// `index-definition`'s own cases, and the gap is named in the body rather than left to look like an
// oversight.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const ROOT = path.join(__dirname, "../..");
const REGISTER = path.join(ROOT, "tests/unit/stubs/prisma-register.mjs");
const SCRIPT = "scripts/create-withdrawal-reference-index.mjs";
const INDEX_NAME = "withdrawal_requests_one_reference_per_shop";

const scratch = (): string => fs.mkdtempSync(path.join(os.tmpdir(), "withdrawal-index-"));

/** Run the step with `scenario` as its database, and return both streams and the exit code. */
const runStep = (scenario: unknown) => {
  const dir = scratch();
  const file = path.join(dir, "scenario.json");
  fs.writeFileSync(file, JSON.stringify(scenario));
  return spawnSync(process.execPath, ["--import", REGISTER, SCRIPT], {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, PRISMA_STUB_SCENARIO: file },
  });
};

const EMPTY = { cursor: { firstBatch: [] } };
const theIndex = {
  name: INDEX_NAME,
  key: { shopId: 1, payoutReference: 1 },
  unique: true,
  partialFilterExpression: { payoutReference: { $gt: "" } },
};
const aGroup = { _id: { shopId: { $oid: "5f0000000000000000000001" }, payoutReference: "RAIL-1" }, n: 2 };

describe("the withdrawal-reference index step", () => {
  it("reports an identical index as already present, and exits 0", () => {
    const result = runStep({ withdrawal_requests: { listIndexes: { cursor: { firstBatch: [theIndex] } } } });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain(`${INDEX_NAME} is already present`);
  });

  it("names the shop and the reference when the build is refused for shared references", () => {
    // The refusal is the finding. A person reading it has to know which shop and which rail
    // reference, or the next thing they do is run another script to find out what this one knew.
    const result = runStep({
      withdrawal_requests: {
        listIndexes: EMPTY,
        createIndexes: { error: "E11000 duplicate key error collection: bingo.withdrawal_requests" },
        aggregate: { ok: 1, cursor: { firstBatch: [aGroup] } },
      },
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Refused: one shop already has two requests carrying the same rail reference.");
    expect(result.stderr).toContain("SHARED RAIL-1 on shop 5f0000000000000000000001 (2 requests)");
    expect(result.stderr).toContain("The release did not go out.");
  });

  it("still reports the refusal when the groups behind it cannot be read", () => {
    // The refusal is the finding and a failed read must not hide it: this arm is the difference
    // between "refused, here is why" and a run that looks like it could not connect.
    const result = runStep({
      withdrawal_requests: {
        listIndexes: EMPTY,
        createIndexes: { error: "E11000 duplicate key error" },
        aggregate: { error: "the aggregate timed out" },
      },
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("(the groups that blocked it could not be read: the aggregate timed out)");
    expect(result.stderr).toContain("Refused: one shop already has two requests carrying the same rail reference.");
  });

  it("says an old index holds the key, and exits 2 because nothing was measured", () => {
    // A rename leaves the old index in place and the server refuses a second one on the same key.
    // This used to fall through to "could not read the database", which sent the operator to check
    // credentials while the cause was an index sitting there under another name.
    const result = runStep({
      withdrawal_requests: {
        listIndexes: EMPTY,
        createIndexes: {
          error: "P2010 raw query failed. Error code: 85. Message: Index already exists with a different name: withdrawal_requests_old_reference",
        },
      },
    });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("already carries an index on the same key under the name withdrawal_requests_old_reference");
    expect(result.stderr).toContain("Nothing changed: the index this script builds is not on the collection.");
  });

  it("answers 1 when the create said ok but the index is not on the collection", () => {
    // The reply is not the collection. This arm is why the script lists the indexes again after the
    // create rather than trusting `ok: 1`.
    const result = runStep({
      withdrawal_requests: { listIndexes: EMPTY, createIndexes: { ok: 1 } },
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(`${INDEX_NAME} is not on withdrawal_requests after the create`);
  });
});
