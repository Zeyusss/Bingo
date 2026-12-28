// The Prisma stub, and the proof that it reaches an arm the tree could not reach before.
//
// One spec points a real client at a refusing `DATABASE_URL`: `deploy-precheck-exit-codes.spec.ts`
// spawns eight scripts against it - six pre-checks and two index steps - and all eight import the
// client, so every one of those runs reaches the connection error and stops there. Thirty-eight
// files under `scripts/` import the client, by
// `grep -rlE "(from|require\()\s*[\"']@prisma/client[\"']" scripts/ --include=*.js --include=*.mjs --include=*.ts`.
// So the arms that only a database can drive - a duplicate refusing an index build, a collection carrying no index at
// all - were reachable by nobody, and nothing would ever pin them.
//
// The stub is not a mock of the client in the test process: the scripts under test are separate
// processes, and they import the client themselves. What reaches them is a resolve hook, registered
// before the entry module loads, that rewrites that one specifier. The first case here is the
// hook's own proof - the same probe, once with the hook and once without, and the stub's marker
// appears only in the hooked run - because a harness whose hook silently did nothing would leave
// every case below passing against the real client and a refused connection.
//
// The second and third cases drive two of the arms through the real script end to end, which is
// what makes this reusable rather than a stub nobody calls: the conflict arm that refuses the build
// and reports the half-applied run, and the verify arm that finds no index.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const ROOT = path.join(__dirname, "../..");
const REGISTER = path.join(ROOT, "tests/unit/stubs/prisma-register.mjs");
const SCRIPT = "scripts/create-email-normalised-index.mjs";

const scratch = (): string => fs.mkdtempSync(path.join(os.tmpdir(), "prisma-stub-"));

const run = (args: string[], env: Record<string, string> = {}) =>
  spawnSync(process.execPath, args, {
    cwd: ROOT,
    encoding: "utf8",
    env: { ...process.env, ...env },
  });

const scenarioFile = (dir: string, scenario: unknown): string => {
  const file = path.join(dir, "scenario.json");
  fs.writeFileSync(file, JSON.stringify(scenario));
  return file;
};

const EMPTY_INDEXES = { cursor: { firstBatch: [] } };

describe("the Prisma stub a spawned script sees", () => {
  it("reaches the process through the hook, and only through the hook", () => {
    const dir = scratch();
    const probe = path.join(dir, "probe.mjs");
    fs.writeFileSync(
      probe,
      [
        'import { PrismaClient } from "@prisma/client";',
        "const client = new PrismaClient();",
        'console.log("marker:" + String(client.stub));',
        'try { await client.$runCommandRaw({ listIndexes: "users" }); } catch (error) { console.log("unscripted:" + error.message); }',
      ].join("\n"),
    );

    const hooked = run(["--import", REGISTER, probe]);
    expect(hooked.status).toBe(0);
    expect(hooked.stdout).toContain("marker:prisma-client-stub");
    // A command with no scenario behind it says so rather than answering with an empty database:
    // a case that forgets to script an arm has to see that, not a quiet empty reply.
    expect(hooked.stdout).toContain("PRISMA_STUB_SCENARIO is not set");

    // The same probe without the hook: whatever it does, it does not get the stub. On a box with
    // the client installed it imports the real one; on a box without it, it fails. Both are the
    // same statement - the marker in the run above came from the hook.
    const bare = run([probe]);
    expect(`${bare.stdout}${bare.stderr}`).not.toContain("prisma-client-stub");
  });

  it("names the arm it was not given rather than answering with an empty database", () => {
    // A scenario that scripts one collection and not the other. The stub has to say which command
    // and which collection it was asked for: an empty answer here reads as a database that agreed,
    // which is the shape of every defect this tree has spent the day closing. Without this case the
    // behaviour can be replaced with `return { cursor: { firstBatch: [] } }` and the suite stays
    // green - measured, which is why the case exists.
    const dir = scratch();
    const scenario = scenarioFile(dir, { sellers: { listIndexes: EMPTY_INDEXES } });
    const probe = path.join(dir, "probe.mjs");
    fs.writeFileSync(
      probe,
      [
        'import { PrismaClient } from "@prisma/client";',
        "const client = new PrismaClient();",
        'try { await client.$runCommandRaw({ listIndexes: "users" }); } catch (error) { console.log("error:" + error.message); }',
      ].join("\n"),
    );

    const result = run(["--import", REGISTER, probe], { PRISMA_STUB_SCENARIO: scenario });
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("nothing scripted for listIndexes on users");
  });

  it("names a model delegate it does not model rather than failing like a broken script", () => {
    // A typed-client call on this stub has no delegate behind it, and the shape it used to fail in
    // was a TypeError naming nothing - "cannot read properties of undefined" - which reads as a bug
    // in the script under test rather than as an arm the harness does not cover. The stub names the
    // property instead, and this case holds that sentence to the behaviour.
    const dir = scratch();
    const probe = path.join(dir, "probe.mjs");
    fs.writeFileSync(
      probe,
      [
        'import { PrismaClient } from "@prisma/client";',
        "const client = new PrismaClient();",
        'try { await client.users.findMany(); } catch (error) { console.log("delegate:" + error.message); }',
      ].join("\n"),
    );

    const result = run(["--import", REGISTER, probe]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("delegate:prisma stub: users is not modelled");
    expect(result.stdout).toContain("$runCommandRaw only");
  });

  it("drives the duplicate refusal and the half-applied exit through the real script", () => {
    const dir = scratch();
    const scenario = scenarioFile(dir, {
      users: {
        listIndexes: EMPTY_INDEXES,
        createIndexes: {
          error: "E11000 duplicate key error collection: bingo.users index: emailNormalised_1",
        },
        aggregate: {
          ok: 1,
          cursor: { firstBatch: [{ _id: "zeyad@example.com", n: 2, ids: ["665f1", "665f2"] }] },
        },
      },
      sellers: { listIndexes: EMPTY_INDEXES, createIndexes: { ok: 1 } },
    });

    const result = run(["--import", REGISTER, SCRIPT], {
      PRISMA_STUB_SCENARIO: scenario,
      DATABASE_URL: "mongodb://stub/",
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("users: refused - two or more rows already carry the same emailNormalised");
    // The rows a person has to decide between, from the aggregate reply the stub answered with.
    expect(result.stderr).toContain('COLLIDES  users  "zeyad@example.com"  x2');
    expect(result.stderr).toContain("users/665f1");
    expect(result.stderr).toContain("users/665f2");
    // The other collection built, so the run is half applied and says which half.
    expect(result.stdout).toContain(
      "sellers: created emailNormalised_one_account_per_address (unique, sparse) on emailNormalised.",
    );
    expect(result.stderr).toContain("Half applied: created in sellers; refused in users.");
  });

  it("drives the verify arm's missing-index refusal through the same hook", () => {
    const dir = scratch();
    const scenario = scenarioFile(dir, {
      users: { listIndexes: EMPTY_INDEXES },
      sellers: { listIndexes: EMPTY_INDEXES },
    });

    const result = run(["--import", REGISTER, SCRIPT, "--verify"], {
      PRISMA_STUB_SCENARIO: scenario,
      DATABASE_URL: "mongodb://stub/",
    });

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("MISSING users has no sparse unique index on (emailNormalised) - found none");
    expect(result.stderr).toContain("MISSING sellers has no sparse unique index on (emailNormalised) - found none");
  });
});
