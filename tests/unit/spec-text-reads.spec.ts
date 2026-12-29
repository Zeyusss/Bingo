// A spec that reads a file as text imports nothing, so no changed-file selection reaches it. Three
// landings went red on main that way in four days: a header literal in
// scripts/check-objectid-columns.mjs (#2770) and a counter literal in the order-lifecycle job
// (#2810). This spec keeps the static map that closes the gap honest in both directions - a file
// read as text that is not in the map fails, and an entry nothing reads any more fails too.
import fs from "fs";
import path from "path";

const { scan, compare, specsFor, writeRefusal } = require("../../scripts/spec-text-reads");
const { spawnSync } = require("child_process");

const ROOT = path.resolve(__dirname, "../..");
const MAP = JSON.parse(fs.readFileSync(path.join(ROOT, "tests/spec-text-reads.json"), "utf8"));

describe("the map of files specs read as text", () => {
  it("agrees with the tree it was written from", () => {
    // The whole instrument in one assertion: scan the tree, compare with the committed map. A cut
    // that makes a spec read a new file, or stops it reading an old one, reds here rather than on
    // main four heads later.
    const found = scan();
    expect(compare(MAP, found)).toEqual({ missing: [], stale: [], changedReaders: [] });
  });

  it("holds the two landings that cost a cycle each, with the reader that pinned them", () => {
    // Not decoration: these are the cases the instrument exists for, and asserting them means a
    // scanner that silently stops finding anything cannot pass by producing an empty map.
    expect(MAP["scripts/check-objectid-columns.mjs"]).toContain(
      "tests/unit/objectid-id-column-acceptance.spec.ts",
    );
    expect(MAP["apps/order-service/src/jobs/order-lifecycle.job.ts"]).toContain(
      "tests/unit/refund-sweep-guards.spec.ts",
    );
  });

  it("holds more than scripts, because the read is any file a spec reads as text", () => {
    // The guard reads the job file's source and a workflow is read as text too, so a map that only
    // knows `scripts/*` would miss both of the cases above.
    const targets = Object.keys(MAP);
    expect(targets.some((file) => file.startsWith(".github/workflows/") && file.endsWith(".yml"))).toBe(true);
    expect(targets.some((file) => file.endsWith(".ts") && file.startsWith("apps/"))).toBe(true);
    expect(targets.some((file) => file.endsWith(".mjs") || file.endsWith(".js"))).toBe(true);
    expect(targets.every((file) => MAP[file].length > 0)).toBe(true);
  });

  it("reports a file a spec reads that the map does not hold", () => {
    // The direction the three landings came from. Fed synthetically, because the alternative is
    // writing a spec into the tree to prove the scanner sees it.
    const found = scan();
    const withOneMore = { ...found, "scripts/not-in-the-map.mjs": ["tests/unit/something.spec.ts"] };
    expect(compare(MAP, withOneMore).missing).toEqual(["scripts/not-in-the-map.mjs"]);
  });

  it("reports an entry nothing reads any more, so the map cannot become the stale thing it replaced", () => {
    const recorded = { ...MAP, "scripts/deleted-long-ago.mjs": ["tests/unit/something.spec.ts"] };
    expect(compare(recorded, scan()).stale).toEqual(["scripts/deleted-long-ago.mjs"]);
  });

  it("reports a file whose readers changed, so a spec that stops reading it is not left looking covered", () => {
    const recorded = { ...MAP, "scripts/check-objectid-columns.mjs": ["tests/unit/some-other.spec.ts"] };
    expect(compare(recorded, scan()).changedReaders).toEqual(["scripts/check-objectid-columns.mjs"]);
  });

  it("is a wired guard, not a check that depends on someone remembering", () => {
    // `--check` is enforced by this spec in the unit suite, and that is enforcement rather than
    // ownership: the manifest cannot say "enforced by a spec", and an entry reading `manual` would
    // say a person must remember - which is the thing this row exists to stop. So the script is a
    // wired guard with a ci.yml step, and this case keeps the entry and the step from rotting apart.
    const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "scripts/guard-manifest.json"), "utf8"));
    const entry = manifest.scripts["spec-text-reads.js"];
    expect(entry).toBeTruthy();
    expect(entry.kind).toBe("guard");
    const ci = fs.readFileSync(path.join(ROOT, ".github/workflows/ci.yml"), "utf8");
    expect(ci).toContain("run: node scripts/spec-text-reads.js --check");
    expect(ci).toContain(`- name: ${entry.step}`);
  });

  it("refuses --write under CI, because a map a machine can regenerate cannot fail", () => {
    // `--write` is this instrument's own failure mode, and the sibling gate (raw-command
    // population) fences the same flag for the same reason. The refusal is a function with a case
    // rather than a line inside main, so the fence is measured and not assumed.
    expect(writeRefusal({})).toBeNull();
    expect(writeRefusal({ CI: "true" })).toMatch(/refused under CI/);
    expect(writeRefusal({ GITHUB_ACTIONS: "true" })).toMatch(/refused under GITHUB_ACTIONS/);
    expect(writeRefusal({ CONTINUOUS_INTEGRATION: "1" })).toMatch(/refused under CONTINUOUS_INTEGRATION/);
    expect(writeRefusal({ CI: "false" })).toBeNull();
  });

  // The CLI half: the function could be right and the wiring wrong, so the flag is driven the way a
  // CI job drives it. The environment is scrubbed and then exactly one variable is set, because a
  // case that inherits the runner's environment tests whichever variables happen to be there: this
  // one asserted a message naming GITHUB_ACTIONS alone and failed on a GitHub runner, where CI is
  // set too and the refusal correctly named both. A case that can only pass where CI is unset is a
  // case that cannot fail in the place it runs.
  const scrubbed = () => {
    const env = { ...process.env };
    for (const name of ["CI", "GITHUB_ACTIONS", "CONTINUOUS_INTEGRATION"]) delete env[name];
    return env;
  };
  const writeWith = (extra: Record<string, string>) => {
    const before = fs.readFileSync(path.join(ROOT, "tests/spec-text-reads.json"), "utf8");
    const run = spawnSync("node", ["scripts/spec-text-reads.js", "--write"], {
      cwd: ROOT,
      env: { ...scrubbed(), ...extra },
      encoding: "utf8",
    });
    const after = fs.readFileSync(path.join(ROOT, "tests/spec-text-reads.json"), "utf8");
    return { status: run.status, stderr: String(run.stderr), unchanged: before === after };
  };

  it.each(["CI", "GITHUB_ACTIONS", "CONTINUOUS_INTEGRATION"])(
    "refuses --write under %s on its own, and leaves the map alone",
    (name) => {
      const run = writeWith({ [name]: "true" });
      expect(run.status).toBe(2);
      expect(run.stderr).toContain(`refused under ${name}.`);
      expect(run.unchanged).toBe(true);
    },
  );

  it("names every variable that is set, which is the shape a GitHub runner has", () => {
    // The case the earlier version needed and did not have: on a runner CI and GITHUB_ACTIONS are
    // both set, so the refusal names both, and a pattern expecting one name fails there while
    // passing locally. This asserts the real shape rather than a single-variable one.
    const run = writeWith({ CI: "true", GITHUB_ACTIONS: "true" });
    expect(run.status).toBe(2);
    expect(run.stderr).toContain("refused under CI, GITHUB_ACTIONS.");
    expect(run.unchanged).toBe(true);
  });

  it("names the specs to run for a changed file", () => {
    // The pre-push half: a cut that moves a number in the ObjectId script runs the spec that pins
    // its header, and one that renames a counter in the job runs the sweep guards.
    expect(specsFor(MAP, ["scripts/check-objectid-columns.mjs"])).toContain(
      "tests/unit/objectid-id-column-acceptance.spec.ts",
    );
    expect(specsFor(MAP, ["apps/order-service/src/jobs/order-lifecycle.job.ts"])).toContain(
      "tests/unit/refund-sweep-guards.spec.ts",
    );
    expect(specsFor(MAP, ["docs/readme.md"])).toEqual([]);
  });
});
