// An index script's refusal branch, driven for the first time.
//
// `create-email-normalised-index.mjs` refuses to build a unique index when two rows already carry the
// same normalised address, and that refusal is the whole reason the script is not a one-line
// createIndex: which row keeps the address is a person's decision, so the run names the rows and
// exits 1 without deleting anything. Until now no case executed that branch. Every case that spawns
// an index script hands it a DATABASE_URL that refuses immediately, which reaches the read-failure
// arm and stops there - the script never sends a createIndexes, so it never sees E11000.
//
// The harness resolves `@prisma/client` to a stub in the spawned process through a resolve hook, so
// the real script runs its real branch against an answer a case chose.
const { spawnIndexScript, REFUSED_DATABASE_URL } = require("../helpers/spawn-index-script");

describe("an index script's refusal branch", () => {
  it("names the colliding rows and exits 1 when the database refuses the index", () => {
    const result = spawnIndexScript("create-email-normalised-index.mjs", { mode: "duplicate" });
    expect(result.status).toBe(1);
    // The code alone is not the finding: the run has to say which rows collide, or a person cannot
    // decide which one keeps the address.
    expect(result.stderr).toContain("refused - two or more rows already carry the same emailNormalised");
    expect(result.stderr).toContain('COLLIDES  users  "zeyad@example.com"  x2');
    expect(result.stderr).toContain("users/6612aa000000000000000001");
    expect(result.stderr).toContain("sellers/6612aa000000000000000002");
    // And that nothing was deleted to make the build pass.
    expect(result.stderr).toContain("Nothing was deleted and no row was changed");
    expect(result.stderr).toContain("Half applied: created in neither collection; refused in users and sellers");
  });

  it("creates the index and exits 0 when the database accepts it", () => {
    // The control: the same harness, the same script, an answer that is not a refusal. Without this a
    // harness that always reported a conflict would pass the case above.
    const result = spawnIndexScript("create-email-normalised-index.mjs", { mode: "create" });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("users: created emailNormalised_one_account_per_address (unique, sparse) on emailNormalised.");
    expect(result.stderr).not.toContain("refused");
  });

  it("reports the index as already present instead of creating it", () => {
    // A second arm reached through the same hook, so the harness is not a single canned answer.
    const result = spawnIndexScript("create-email-normalised-index.mjs", { mode: "present" });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("is already present; nothing to create.");
  });

  it("is the harness that makes the branch reachable: the same environment without it dies on the read", () => {
    // The proof that this is new capability and not a branch that was already covered. Same script,
    // same mode, no hook: the client connects, the read fails, and the run exits 2 having sent no
    // createIndexes at all - which is exactly the state every existing spawn case is in.
    const withoutHook = spawnIndexScript("create-email-normalised-index.mjs", {
      mode: "duplicate",
      stub: false,
      databaseUrl: REFUSED_DATABASE_URL,
    });
    expect(withoutHook.status).toBe(2);
    expect(withoutHook.stderr).not.toContain("refused - two or more rows");
  });
});
