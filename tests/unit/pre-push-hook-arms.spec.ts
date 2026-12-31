// The pre-push hook has to tell "the gate compiled this branch's files and found no error" from
// "the gate had nothing to check". Both exit 0, and the hook used to separate them by matching the
// gate's prose: `/NOTHING TO CHECK/i` on the spec gate's output, `/nothing to check/i` on the app
// gate's. So the two greens were one substring of prose apart, and rewording either gate's skip line
// - the edit a gate's output gets for free - turned a skip into a pass with nothing going red.
//
// The cases below drive the hook itself, end to end, in a throwaway repository: a base commit, a
// cut commit, and stub gates whose prose and whose evidence record are set independently. The
// stubs are the point. A stub that prints a reworded skip line and writes the record of a skip must
// be read as a skip, and a stub that prints a clean-looking line and writes no record must be
// refused rather than reported clean - neither of which a test of the classifier alone can show,
// because the defect was in how the hook read the gate, not in what it did with the answer.
//
// What the harness does not cover: the real gates. It proves the hook reads the record each gate is
// documented to write; that the gates write it is the two gates' own specs' question, and the real
// drive on a machine with node_modules is the one that closes both.
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(__dirname, "../..");

/** The evidence record a stub gate writes, or null for a gate that writes none. */
type GateRecord = Record<string, unknown> | null;

const git = (cwd: string, ...args: string[]) => {
  execFileSync(
    "git",
    ["-c", "user.name=Case", "-c", "user.email=case@example.invalid", "-c", "commit.gpgsign=false", ...args],
    { cwd, stdio: "ignore" },
  );
};

// A gate stub: it answers `--base`, writes the record it was given to `--evidence-out` when there
// is one, prints the prose it was given, and exits with the status it was given. Prose and record
// are set apart on purpose - that is the drift these cases exist for.
const gateStub = (record: GateRecord, prose: string, status = 0) => `
const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const value = (name) => {
  const at = args.indexOf(name);
  return at === -1 ? null : args[at + 1];
};
const record = ${JSON.stringify(record)};
const out = value("--evidence-out");
if (out && record) {
  fs.mkdirSync(path.dirname(out), { recursive: true });
  // The head as well as the base: a record is evidence for one commit of one diff, and every case
  // below that expects a classification now depends on the stub saying which commit it measured.
  // Before row 4334 this line wrote the base alone, which is how six cases stayed green over a reader
  // that never compared a head.
  const head = require("node:child_process").execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  fs.writeFileSync(out, JSON.stringify(Object.assign({ base: value("--base"), head }, record)) + "\\n");
}
process.stdout.write(${JSON.stringify(prose)} + "\\n");
process.exit(${status});
`;

/** The `git` this box runs, so a shim below can delegate to it rather than reimplement it. */
const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();

/**
 * A PATH whose `git` fails the first `rev-parse HEAD` and delegates everything else.
 *
 * Row 4335 is about the caller's own head read failing, and the hook reads its own head before it
 * spawns a gate - `scripts/pre-push-spec-check.mjs:78-84`, and the first gate starts at `:125` - so
 * the first `rev-parse HEAD` in a run is the caller's. The stub gates' own read afterwards has to
 * succeed, or the record would carry no head and the case would be about the record rather than
 * about the caller. Hence one failure, then delegation.
 */
const headBlindPath = (dir: string) => {
  const bin = join(dir, "bin");
  mkdirSync(bin, { recursive: true });
  const marker = join(dir, "head-read-failed");
  writeFileSync(
    join(bin, "git"),
    [
      "#!/bin/sh",
      `if [ "$1" = "rev-parse" ] && [ "$2" = "HEAD" ] && [ ! -f "${marker}" ]; then`,
      `  : > "${marker}"`,
      "  exit 1",
      "fi",
      `exec "${realGit}" "$@"`,
      "",
    ].join("\n"),
  );
  chmodSync(join(bin, "git"), 0o755);
  return bin;
};

/** Run the real hook in a throwaway repository whose gates are the two stubs. */
const harness = (
  specs: GateRecord,
  specsProse: string,
  apps: GateRecord,
  appsProse: string,
  options: { headReadFails?: boolean } = {},
) => {
  const dir = mkdtempSync(join(tmpdir(), "pre-push-hook-"));
  mkdirSync(join(dir, "scripts", "lib"), { recursive: true });
  git(dir, "init", "-q", "-b", "cut");
  writeFileSync(join(dir, "note.txt"), "base\n");
  git(dir, "add", "note.txt");
  git(dir, "commit", "-qm", "Base");
  // What the hook compares against. `git merge-base origin/master HEAD` is its base, so the ref has
  // to exist before the cut commit does.
  git(dir, "update-ref", "refs/remotes/origin/master", "HEAD");
  writeFileSync(join(dir, "note.txt"), "cut\n");
  git(dir, "commit", "-qam", "Cut");

  copyFileSync(join(root, "scripts/pre-push-spec-check.mjs"), join(dir, "scripts/pre-push-spec-check.mjs"));
  // The hook's own helpers travel with it: `route-registration-diff.js` for the admin canary arm and
  // `pre-push-arms.js` for the classification. The whole directory, so a third one added later does
  // not make this harness fail for a reason that is not the case's.
  cpSync(join(root, "scripts/lib"), join(dir, "scripts/lib"), { recursive: true });
  writeFileSync(join(dir, "scripts/check-commit-identity-shape.mjs"), "process.exit(0);\n");
  writeFileSync(join(dir, "scripts/select-affected-specs.js"), 'console.log(JSON.stringify({ specs: [] }));\n');
  writeFileSync(join(dir, "scripts/typecheck.js"), "process.exit(0);\n");
  writeFileSync(join(dir, "scripts/typecheck-changed-specs.js"), gateStub(specs, specsProse));
  writeFileSync(join(dir, "scripts/typecheck-changed-apps.js"), gateStub(apps, appsProse));

  const run = spawnSync(process.execPath, ["scripts/pre-push-spec-check.mjs"], {
    cwd: dir,
    encoding: "utf8",
    ...(options.headReadFails ? { env: { ...process.env, PATH: `${headBlindPath(dir)}:${process.env.PATH ?? ""}` } } : {}),
  });
  return { status: run.status, output: `${run.stdout ?? ""}${run.stderr ?? ""}` };
};

// The records the real gates write for the two kinds of nothing.
const specsSkipped: Record<string, unknown> = { ran: false, files: [] };
const appsSkipped: Record<string, unknown> = { reason: "no-changed-path", apps: [] };

describe("the pre-push hook's two greens", () => {
  it("reads a reworded skip as a skip, not as a check", () => {
    // The prose says what the old hook matched on, with the phrase it matched removed: this is the
    // edit that turned a skip into a pass, and the record is the one the gate writes for a skip.
    const result = harness(
      specsSkipped,
      "no specs changed against origin/master, so nothing was type-checked",
      appsSkipped,
      "no changed path under apps/ or packages/, so nothing was compiled",
    );

    expect(result.status).toBe(0);
    expect(result.output).toContain("specs nothing to check (no spec file changed)");
    expect(result.output).toContain("apps nothing to check (no changed path under apps/ or packages/)");
    expect(result.output).not.toContain("checked, no error");
  });

  it("reads a measured run as a check, whatever it printed", () => {
    const result = harness(
      { ran: true, files: ["tests/unit/example.spec.ts"] },
      "1 spec file(s) changed; type-checking them",
      { reason: "measured", apps: ["order-service"] },
      "1 project(s) to compile",
    );

    expect(result.status).toBe(0);
    expect(result.output).toContain("specs checked, no error; apps checked, no error");
  });

  it("follows the record in the other direction too, so the sentence never decides", () => {
    // A gate that says "nothing to check" in prose and lists a compiled file in its record measured
    // something. Reading the prose here would under-report a check, which is the same reader failing
    // the other way round.
    const result = harness(
      { ran: true, files: ["tests/unit/example.spec.ts"] },
      "NOTHING TO CHECK: no spec files changed",
      appsSkipped,
      "nothing to check",
    );

    expect(result.status).toBe(0);
    expect(result.output).toContain("specs checked, no error");
  });

  it("refuses an arm that wrote no record, rather than reporting it clean", () => {
    const result = harness(null, "no specs changed, so nothing was type-checked", appsSkipped, "nothing to check");

    expect(result.status).toBe(1);
    expect(result.output).toContain("the specs arm's result is not one this hook can read");
    expect(result.output).toContain("no evidence was written");
    expect(result.output).not.toContain("checked, no error");
  });

  it("refuses evidence written for another diff", () => {
    const result = harness({ ...specsSkipped, base: "0".repeat(40) }, "nothing to check", appsSkipped, "nothing to check");

    expect(result.status).toBe(1);
    expect(result.output).toContain("its evidence is for 0000000000000000000000000000000000000000");
  });

  it("refuses a record with no head on it, because a base cannot say which commit was measured", () => {
    // The sibling of the case above, and the gap row 4334 was filed on: the base was required here and
    // the head was not, so a record that stopped carrying a head was classified against the base alone,
    // and a base cannot tell a run of this diff from a run of a neighbouring one. `head: null` is a shape
    // the writer produces rather than a hypothetical: `typecheck-changed-apps.js` writes it when its own
    // `rev-parse HEAD` fails.
    const result = harness({ ...specsSkipped, head: null }, "nothing to check", appsSkipped, "nothing to check");

    expect(result.status).toBe(1);
    expect(result.output).toContain("its evidence carries no head, and this run is at");
    expect(result.output).not.toContain("checked, no error");
  });

  it("refuses evidence written for another head, the way it refuses another base", () => {
    // The head half of the case above it, kept separate so a reader that compares one and not the
    // other has a case that names which half went missing.
    const result = harness({ ...specsSkipped, head: "0".repeat(40) }, "nothing to check", appsSkipped, "nothing to check");

    expect(result.status).toBe(1);
    expect(result.output).toContain("its evidence is for head 0000000000000000000000000000000000000000");
  });

  it("reads a measured record that compiled no project as a skip, not as a check", () => {
    // Row 4333. The apps arm asked for `reason === "measured"` and nothing else, where the specs arm
    // asks for a non-empty set, and the module's own header says an empty set is a measurement of
    // nothing. Today the app gate writes `no-changed-path` or `no-importing-project` before it can
    // write `measured` with nothing in it, so this is a case about the condition rather than about a
    // state the gate reaches - which is the whole of the finding: the rule held by the order of two
    // returns, not by its own condition.
    const result = harness(specsSkipped, "nothing to check", { reason: "measured", apps: [] }, "0 project(s) to compile");

    expect(result.status).toBe(0);
    expect(result.output).toContain("apps nothing to check (the gate measured no project)");
    expect(result.output).not.toContain("apps checked, no error");
  });

});

// Row 4335. The record's head was made required by row 4334 and the caller's was not: the comparison
// read `if (head && record.head !== head)`, so a caller whose own `rev-parse` failed passed a falsy
// head, both comparisons were skipped, and the arm came out `checked` with neither side naming a
// commit. The fix is on the caller's side - a head it passes that the comparison cannot skip - and
// the classifier refuses that value instead of reading past it.
describe("the caller's own head", () => {
  it("refuses an arm rather than reporting it checked when this run could not read its own head", () => {
    // Nothing in the record is wrong here: both figures come from the stub gate's own
    // `git rev-parse HEAD`, so the evidence names this very commit. What failed is the hook's read of
    // its own head, and that is the state the old comparison read as clean. The case below it is the
    // same run with the read intact, so the pair shows what the head buys.
    const result = harness(
      { ran: true, files: ["tests/unit/example.spec.ts"] },
      "1 spec file(s) changed; type-checking them",
      { reason: "measured", apps: ["order-service"] },
      "1 project(s) to compile",
      { headReadFails: true },
    );

    expect(result.status).toBe(1);
    expect(result.output).toContain("this run could not read its own head");
    expect(result.output).not.toContain("checked, no error");
  });

  it("reports those same arms checked when the caller can name its head", () => {
    const result = harness(
      { ran: true, files: ["tests/unit/example.spec.ts"] },
      "1 spec file(s) changed; type-checking them",
      { reason: "measured", apps: ["order-service"] },
      "1 project(s) to compile",
    );

    expect(result.status).toBe(0);
    expect(result.output).toContain("specs checked, no error; apps checked, no error");
  });

  it("refuses the sentinel and a falsy head alike, and only over a head it cannot name", () => {
    // The classifier on its own, because the two callers reach it with two shapes: the hook passes
    // `UNRESOLVED_HEAD` and the lane command passes the same sentinel from an empty `rev-parse`. A
    // reader that knew one shape and skipped the other would be the hole again with a new name.
    const arms = require("../../scripts/lib/pre-push-arms.js") as {
      classifyArm: (input: {
        gate: string;
        status: number;
        record: GateRecord;
        base: string;
        head: string | null;
      }) => { state: string; why?: string };
      UNRESOLVED_HEAD: string;
    };
    const record = { base: "a".repeat(40), head: "b".repeat(40), ran: true, files: ["tests/unit/example.spec.ts"] };
    const input = { gate: "specs", status: 0, record, base: record.base };

    const sentinel = arms.classifyArm({ ...input, head: arms.UNRESOLVED_HEAD });
    const falsy = arms.classifyArm({ ...input, head: null });
    const named = arms.classifyArm({ ...input, head: record.head });

    expect(sentinel.state).toBe("unclassified");
    expect(sentinel.why).toContain("could not read its own head");
    expect(falsy.state).toBe("unclassified");
    expect(falsy.why).toContain("could not read its own head");
    // The control: the same record and base, with a head the caller can name, is a check. Without it
    // the two refusals above would pass over a reader that refuses everything.
    expect(named.state).toBe("checked");
  });

  it("has both callers pass the sentinel rather than a value that can be skipped", () => {
    // The lane command spawns the type gates, so it is read rather than driven here: what matters is
    // the value it passes, and a `null` or a bare `.trim()` there is the hole whatever the classifier
    // does with it.
    const hook = readFileSync(join(root, "scripts/pre-push-spec-check.mjs"), "utf8");
    const lane = readFileSync(join(root, "scripts/lane-typecheck.mjs"), "utf8");

    expect(hook).toContain("UNRESOLVED_HEAD");
    expect(hook).not.toContain("headRev.stdout.trim() : null");
    expect(lane).toContain("UNRESOLVED_HEAD");
    expect(lane).not.toContain('git("rev-parse", "HEAD").stdout.trim();');
  });
});

describe("the pre-push hook's refusals", () => {
  it("refuses a reason it does not recognise, so a new answer has to be taught rather than assumed", () => {
    const result = harness(specsSkipped, "nothing to check", { reason: "skipped-for-speed", apps: [] }, "nothing to check");

    expect(result.status).toBe(1);
    expect(result.output).toContain("a result this module does not recognise");
    expect(result.output).toContain('reason="skipped-for-speed"');
  });
});
