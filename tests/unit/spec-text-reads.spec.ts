// A spec that reads a file as text imports nothing, so no changed-file selection reaches it. Three
// landings went red on main that way in four days: a header literal in
// scripts/check-objectid-columns.mjs (#2770) and a counter literal in the order-lifecycle job
// (#2810). This spec keeps the static map that closes the gap honest in both directions - a file
// read as text that is not in the map fails, and an entry nothing reads any more fails too.
import fs from "fs";
import os from "os";
import path from "path";

const { scan, scanWithBlind, blindRecord, compareBlind, compare, specsFor, writeRefusal } = require(
  "../../scripts/spec-text-reads",
);
const { spawnSync } = require("child_process");

const ROOT = path.resolve(__dirname, "../..");
const MAP = JSON.parse(fs.readFileSync(path.join(ROOT, "tests/spec-text-reads.json"), "utf8"));
const BLIND = JSON.parse(fs.readFileSync(path.join(ROOT, "tests/spec-text-reads-blind.json"), "utf8"));

describe("the map of files specs read as text", () => {
  it("agrees with the tree it was written from", () => {
    // The whole instrument in one assertion: scan the tree, compare with the committed map. A cut
    // that makes a spec read a new file, or stops it reading an old one, reds here rather than on
    // main four heads later.
    const found = scan();
    expect(compare(MAP, found)).toEqual({ missing: [], stale: [], changedReaders: [] });
  });

  it("holds every read site it could not resolve, with the reason", () => {
    // The map only has entries, so a read that resolved to nothing was indistinguishable from a read
    // that was never there: a chain of four constants produced no entry and no PROBLEM line, and a
    // read the old terminator class missed was not "unresolved", it was invisible. The blind record
    // is the other half of the answer - a file with three runtime-built paths says so, and a file
    // that starts holding one reds here until someone accepts it in the record.
    const found = blindRecord(scanWithBlind().blind);
    expect(compareBlind(BLIND, found)).toEqual([]);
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

  // The short-tree fixture, shared by the two fences below: a temporary git tree holding three
  // specs, and a record whose one entry names a spec the index lists. `shorten()` deletes that spec
  // from disk, so the tree becomes a fragment of what the checkout says it holds - the shape that
  // printed 264 problems and meant nothing.
  const shortTree = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spec-text-reads-short-"));
    const write = (rel: string, body: string) => {
      const full = path.join(dir, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, body);
    };
    for (const spec of ["tests/unit/a.spec.ts", "tests/unit/b.spec.ts", "tests/unit/c.spec.ts"]) {
      write(spec, 'it("x", () => {\n  expect(1).toBe(1);\n});\n');
    }
    write("tests/spec-text-reads-blind.json", "{}\n");
    write("tests/spec-text-reads.json", "{}\n");
    spawnSync("git", ["init", "-q"], { cwd: dir });
    spawnSync("git", ["add", "-A"], { cwd: dir });
    const mapPath = path.join(dir, "tests/spec-text-reads.json");
    const run = (flag: string, env?: NodeJS.ProcessEnv) =>
      spawnSync("node", [path.join(ROOT, "scripts/spec-text-reads.js"), flag, "--root", dir], {
        encoding: "utf8",
        ...(env ? { env } : {}),
      });
    const shorten = () => {
      write(
        "tests/spec-text-reads.json",
        JSON.stringify({ "scripts/spec-text-reads.js": ["tests/unit/c.spec.ts"] }, null, 2) + "\n",
      );
      fs.rmSync(path.join(dir, "tests/unit/c.spec.ts"));
    };
    return { dir, run, shorten, mapPath };
  };

  it("refuses a short tree before judging an entry, and says on the verdict line how much it read", () => {
    // The night this exists for: a `--check` on a checkout a time limit had cut short at 2273 of 3274
    // files reported 264 problems, and every one was a record entry whose spec that fragment could not
    // see. That output is indistinguishable from real staleness, so it was one step from being reported
    // as a defect that did not exist - and a reader who learns that 264 can mean nothing discounts the
    // first real 264 too. So the count is compared to the checkout BEFORE an entry is judged, and the
    // verdict line carries it whether the run passes or fails.
    //
    // Driven through the CLI against a fixture tree rather than through `preflight` directly: the
    // defect this closes was in the wiring - the count existed and nothing compared it - and a case
    // that calls the function cannot see whether `main` asks it at all.
    const tree = shortTree();
    try {
      // The control: the whole tree, so a script that refused everything could not pass this case.
      const complete = tree.run("--check");
      expect(complete.status).toBe(0);
      expect(String(complete.stdout)).toContain("3 of 3 spec file(s) walked");

      // The fragment, with an entry whose spec it cannot see: the shape that printed 264 problems.
      tree.shorten();
      const short = tree.run("--check");
      expect(short.status).toBe(2);
      expect(String(short.stderr)).toContain("refused before judging any entry");
      expect(String(short.stderr)).toContain("2 of the 3 spec file(s)");
      expect(String(short.stderr)).toContain("Nothing was judged");
      // The point of the fence: not one entry was judged, so the stale-looking entry prints no PROBLEM.
      expect(String(short.stdout)).not.toContain("PROBLEM");
    } finally {
      fs.rmSync(tree.dir, { recursive: true, force: true });
    }
  });

  it("refuses --write on a short tree and leaves the record exactly as it was", () => {
    // `--write` is the worse half of the same fence: a map regenerated from a fragment would replace
    // the record with one written from the files that happened to arrive, and that loss is not a red
    // anybody sees - the record would simply be smaller and agree with the fragment that wrote it.
    // So the refusal is driven through the flag, and the assertion that matters is the bytes: the
    // record is identical afterwards, which is what says the fence protected it rather than merely
    // printed a sentence about protecting it.
    const tree = shortTree();
    try {
      tree.shorten();
      const before = fs.readFileSync(tree.mapPath, "utf8");
      // The CI fence is a different refusal and would make this case pass for the wrong reason on a
      // runner, so the environment is scrubbed the way the --write cases below scrub it.
      const short = tree.run("--write", scrubbed());
      expect(short.status).toBe(2);
      expect(String(short.stderr)).toContain("refused before judging any entry");
      expect(String(short.stderr)).toContain("2 of the 3 spec file(s)");
      expect(fs.readFileSync(tree.mapPath, "utf8")).toBe(before);
    } finally {
      fs.rmSync(tree.dir, { recursive: true, force: true });
    }
  });


  it("leaves a spec that left the tree between the listing and the read out of the map", () => {
    // The race the guard is for, made deterministic: the listing names a file the tree no longer has
    // when the read arrives. `tests/unit/typecheck-gate.spec.ts` writes a throwaway declaration under
    // `tests/` and unlinks it in a `finally`, and this read used to be unguarded, so a walk that
    // listed that file and read it after the unlink exited the whole check with ENOENT - green on
    // either spec alone, red in a full run depending on where the two landed. A phantom entry on the
    // first `readdir` is exactly what that leaves behind, and the re-list is what tells it apart from
    // a file that is on disk and cannot be read.
    const tree = shortTree();
    const real = fs.readdirSync;
    let phantoms = 0;
    const spy = jest.spyOn(fs, "readdirSync").mockImplementation(((dir: any, options: any) => {
      const entries = (real as any)(dir, options);
      if (options?.withFileTypes && String(dir).endsWith(path.join("tests", "unit")) && phantoms === 0) {
        phantoms += 1;
        return [...entries, { name: "ghost.spec.ts", isDirectory: () => false }];
      }
      return entries;
    }) as any);
    try {
      const { vanished, unreadable, specFiles } = scanWithBlind(tree.dir);
      expect(unreadable).toEqual([]);
      expect(vanished.join(" ")).toContain("tests/unit/ghost.spec.ts");
      // The walk is the fresh listing and it still holds every spec that is there.
      expect(specFiles).toBe(3);
    } finally {
      spy.mockRestore();
      fs.rmSync(tree.dir, { recursive: true, force: true });
    }
  });

  it("names a spec that left the tree between the listing and the read on stderr", () => {
    // The other half of the same arm, and the half the manifest's doesNotCover claims: a file that was
    // listed and is gone by the read is not a failure, but it is said out loud, because a map written
    // without it would be silently smaller than the tree. Driven through the CLI, so removing the
    // console.error that prints it reds this case - the case above only proves `scanWithBlind` returns
    // the name, not that anything reports it.
    const tree = shortTree();
    // The phantom is injected inside the child, before the script loads, so the listing and the read
    // happen in the process that does the work. A spy in this process would not reach a spawned CLI.
    const preload = path.join(tree.dir, "phantom.cjs");
    fs.writeFileSync(
      preload,
      [
        'const fs = require("node:fs");',
        'const path = require("node:path");',
        "const real = fs.readdirSync;",
        "let injected = false;",
        "fs.readdirSync = function (dir, options) {",
        "  const entries = real.call(fs, dir, options);",
        "  if (!injected && options && options.withFileTypes && String(dir).endsWith(path.join('tests', 'unit'))) {",
        "    injected = true;",
        "    return [...entries, { name: 'ghost.spec.ts', isDirectory: () => false, isFile: () => true }];",
        "  }",
        "  return entries;",
        "};",
        "",
      ].join("\n"),
    );
    try {
      const run = spawnSync(
        "node",
        ["-r", preload, path.join(ROOT, "scripts/spec-text-reads.js"), "--check", "--root", tree.dir],
        { encoding: "utf8" },
      );
      // Not a failure: the race is what a throwaway spec written and unlinked looks like from here.
      expect(run.status).toBe(0);
      expect(String(run.stderr)).toContain("1 spec file(s) left the tree between the listing and the read");
      expect(String(run.stderr)).toContain("tests/unit/ghost.spec.ts");
    } finally {
      fs.rmSync(tree.dir, { recursive: true, force: true });
    }
  });

  it("reds on a spec that is still in the tree and cannot be read, because no race explains it", () => {
    // The other arm, and the one that keeps this from being a check that cannot fail: the re-list
    // still names the file, so it is on disk and the read still fails - a permissions problem, a file
    // a bad merge left broken. The map would be written without it, so the run stops instead.
    //
    // A link that points at itself is the deterministic stand-in: the walk lists it by its name and
    // the read fails on it whatever user the suite runs as, where a chmod would pass under root.
    const tree = shortTree();
    try {
      const broken = path.join(tree.dir, "tests/unit/b.spec.ts");
      fs.rmSync(broken);
      fs.symlinkSync("b.spec.ts", broken);
      const result = tree.run("--check");
      expect(result.status).toBe(1);
      expect(String(result.stderr)).toContain("tests/unit/b.spec.ts");
      expect(String(result.stderr)).toContain("cannot be read");
      expect(String(result.stderr)).toContain("the map would be written without them");
    } finally {
      fs.rmSync(tree.dir, { recursive: true, force: true });
    }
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

  // The shapes the resolver used to answer wrongly or not at all. Each one is a tree of its own, so
  // the case measures the resolver and not whatever the real tests happen to contain - the tree has
  // no reassigned read today, and a case that needed one in the tree would be a case that cannot run.
  const fixture = (files: Record<string, string>) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "spec-text-reads-"));
    for (const [name, body] of Object.entries(files)) {
      const abs = path.join(root, name);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, body);
    }
    return root;
  };
  const SPEC = "tests/unit/probe.spec.ts";
  // The fixture bodies are strings, and a read call spelled out in one would be a read site of this
  // spec like any other - the scanner cannot tell a call inside a string from a call. So the name is
  // built in two pieces, and this file holds no read site the tree does not have. The call is not
  // spelled in this comment either, for the same reason: spelling it made this file a site whose
  // argument ran on into whatever followed, and the map recorded a reader that does not exist.
  const READ = "read" + "FileSync";

  it("follows a path named through six constants, which is where the old limit of three stopped", () => {
    // `depth = 3` returned at `depth === 0` without recording that it had stopped, so the read was
    // neither resolved nor counted. Measured, not assumed: a chain of four resolves even at depth
    // three, because a level's literals are read before the limit is checked - the silence starts one
    // hop later, at the fifth name. This case is six, so dropping the limit back to three reds it.
    const root = fixture({
      "scripts/probe.txt": "x",
      [SPEC]: [
        `const A = path.join(__dirname, "..", "..", "scripts/probe.txt");`,
        "const B = A;",
        "const C = B;",
        "const D = C;",
        "const E = D;",
        "const F = E;",
        "const G = F;",
        `const text = fs.${READ}(G, "utf8");`,
      ].join("\n"),
    });
    const { map, blind } = scanWithBlind(root);
    expect(map["scripts/probe.txt"]).toEqual([SPEC]);
    expect(blind).toEqual([]);
  });

  // The segments are assembled rather than written out, for the same reason READ is: this spec is
  // scanned like any other, and a literal join written here would be a read site of this file - the
  // scanner cannot tell a call inside a string from a call.
  const SEGMENTS = ['"tests"', '"ui"', '"ui.mjs"'].join(", ");

  it("composes one path.join whose every segment is written down", () => {
    // Six segments in one path, and the literal loop read each of them on its own: "ui.mjs" alone is
    // a file from neither the spec's directory nor the root, so the read resolved to nothing and was
    // recorded blind while every segment of it was in the source. The real tree had exactly one site
    // of this shape - the ui noise spec, whose harness path was joined segment by segment.
    const root = fixture({
      "tests/ui/ui.mjs": "// harness\n",
      [SPEC]: [
        `const text = fs.${READ}(path.join(__dirname, "..", "..", ${SEGMENTS}), "utf8");`,
      ].join("\n"),
    });
    const { map, blind } = scanWithBlind(root);
    expect(map["tests/ui/ui.mjs"]).toEqual([SPEC]);
    expect(blind).toEqual([]);
  });

  it("does not compose a join with a name in it, because a partial path is a wrong path", () => {
    // The fold stops at the first segment that is not written down. Composing around it would answer
    // a path the source does not name - here it would drop the `name` segment and land on a file that
    // exists - which is the confident wrong answer this scanner refuses everywhere else.
    // The fixture holds the file a skipping fold would land on: dropping the `name` segment leaves
    // "tests/ui.mjs", which exists here. Without it the case would pass on a fold that skipped the
    // name and landed on nothing, which is the wrong reason to be green.
    const root = fixture({
      "tests/ui/ui.mjs": "// harness\n",
      "tests/ui.mjs": "// the file a fold that skipped the name would land on\n",
      [SPEC]: [
        `const name = "ui";`,
        `const text = fs.${READ}(path.join(__dirname, "..", "..", "tests", name, "ui.mjs"), "utf8");`,
      ].join("\n"),
    });
    const { map, blind } = scanWithBlind(root);
    expect(map["tests/ui/ui.mjs"]).toBeUndefined();
    expect(map["tests/ui.mjs"]).toBeUndefined();
    expect(blind.map((entry: { why: string }) => entry.why)).toEqual(["name-followed-to-nothing"]);
  });

  it("refuses a name assigned twice, because the declaration's value is a confident wrong answer", () => {
    // `let Q = "probe1.txt"; Q = "probe9.txt"; readFileSync(Q)` recorded probe1 and dropped probe9.
    // The base produced nothing for this shape; the first version of this cut produced a wrong entry
    // with the confidence of a resolved one, which is the worse of the two.
    const root = fixture({
      "scripts/probe1.txt": "one",
      "scripts/probe9.txt": "nine",
      [SPEC]: [
        `let Q = path.join(__dirname, "..", "..", "scripts/probe1.txt");`,
        `Q = path.join(__dirname, "..", "..", "scripts/probe9.txt");`,
        `const text = fs.${READ}(Q, "utf8");`,
      ].join("\n"),
    });
    const { map, blind } = scanWithBlind(root);
    expect(map["scripts/probe1.txt"]).toBeUndefined();
    expect(map["scripts/probe9.txt"]).toBeUndefined();
    expect(blind.map((entry: { why: string }) => entry.why)).toEqual(["assigned-more-than-once"]);
  });

  it("does not end a call at a parenthesis inside a string literal", () => {
    // A counter that closes at the first `)` records `"scripts/paren` as the path - the
    // reassignment's shape in the other direction. The literal is the whole argument on purpose: one
    // `)` inside a call nested two deep is absorbed by the inner call's own depth, so a fixture like
    // `join("a)b", p)` does not discriminate between a walker that skips strings and one that does
    // not, and a case that cannot tell them apart is worse than no case.
    const root = fixture({
      "scripts/paren)copy.txt": "x",
      [SPEC]: `const text = fs.${READ}("scripts/paren)copy.txt", "utf8");`,
    });
    const { map, blind } = scanWithBlind(root);
    expect(map["scripts/paren)copy.txt"]).toEqual([SPEC]);
    expect(blind).toEqual([]);
  });

  it("records a call written inside a string literal as text the spec carries, not as a read", () => {
    // The nine sites in tests/unit/test-repo-paths.spec.ts were nine blind sites in a record about a
    // file nobody was reading: each case hands source text to a parser, and the call in that text is
    // a string the case carries. `blankedRanges` says which characters are a literal, so the
    // occurrence is recorded as `inside-a-string` and never resolved - and the file it names is not
    // an entry in the map, because this spec does not read it.
    const root = fixture({
      "scripts/carried.txt": "x",
      [SPEC]: `const carried = 'const text = fs.${READ}(join(ROOT, "scripts", "carried.txt"), "utf8");';`,
    });
    const { map, blind } = scanWithBlind(root);
    expect(map["scripts/carried.txt"]).toBeUndefined();
    expect(blind.map((entry: { why: string }) => entry.why)).toEqual(["inside-a-string"]);
  });

  it("holds the parser spec's nine carried sites, and no entry for the paths they name", () => {
    // The record and the map, measured on the tree rather than a fixture: nine sites carried as
    // text, and no map entry for any path inside them. A scanner that started resolving those
    // strings again reds here before it reds on main four heads later.
    const found = blindRecord(scanWithBlind().blind);
    expect(found["tests/unit/test-repo-paths.spec.ts"]).toEqual({ "inside-a-string": 9 });
    expect(Object.keys(scan()).filter((file) => file === "scripts/one.js" || file === "scripts/two.js")).toEqual([]);
  });

  it("records a call written inside a regex literal as text, which is the branch nothing else reaches", () => {
    // `blankedRanges` reports a regex literal as its own kind, and no file in the tree carries a call
    // inside one - so without this case `inside-a-regex` is a name no fixture can make true, the same
    // shape as a clause no input can reach. The target file exists, so a pass that stopped blanking
    // the regex kind would resolve it and the map would gain an entry for a file this spec never reads.
    // No path join in the fixture, so the case adds no carried line of its own: the regex names its
    // path directly, which is what keeps the register at the count the tree already had.
    const root = fixture({
      "tests/unit/scripts/regex-carried.txt": "x",
      [SPEC]: `const pattern = /${READ}("scripts/regex-carried.txt", "utf8")/;`,
    });
    const { map, blind } = scanWithBlind(root);
    expect(map["tests/unit/scripts/regex-carried.txt"]).toBeUndefined();
    expect(blind.map((entry: { why: string }) => entry.why)).toEqual(["inside-a-regex"]);
  });

  it("holds a read whose next character is }, ] or ;, which the terminator class did not all match", () => {
    // `[,)]` decided where a call ended by looking at what came after it, so a read in an array, in a
    // template substitution, or as a whole statement ended somewhere the class did not accept and the
    // read was never seen at all - not unresolved, absent.
    const root = fixture({
      "scripts/brace.txt": "x",
      "scripts/bracket.txt": "x",
      "scripts/semicolon.txt": "x",
      [SPEC]: [
        `const inArray = [fs.${READ}(path.join(__dirname, "..", "..", "scripts/bracket.txt"), "utf8")];`,
        `const inTemplate = \`\${fs.${READ}(path.join(__dirname, "..", "..", "scripts/brace.txt"), "utf8")}\`;`,
        `fs.${READ}(path.join(__dirname, "..", "..", "scripts/semicolon.txt"), "utf8");`,
      ].join("\n"),
    });
    const { map } = scanWithBlind(root);
    expect(map["scripts/bracket.txt"]).toEqual([SPEC]);
    expect(map["scripts/brace.txt"]).toEqual([SPEC]);
    expect(map["scripts/semicolon.txt"]).toEqual([SPEC]);
  });

  it("holds a read whose literal sits past the two-hundred-character window", () => {
    const long = `deep/${"a".repeat(220)}.txt`;
    const root = fixture({
      [`scripts/${long}`]: "x",
      [SPEC]: `const text = fs.${READ}(path.join(__dirname, "..", "..", "scripts/${long}"), "utf8");`,
    });
    expect(scanWithBlind(root).map[`scripts/${long}`]).toEqual([SPEC]);
  });

  it("reports a blind site the record does not hold, and one the record holds that is gone", () => {
    // Both directions, because a record that only ever grows is a record nobody prunes, and a count
    // that can only be added to is not a count of anything.
    const recorded = { "tests/unit/known.spec.ts": { "built-at-runtime": 2 } };
    expect(compareBlind(recorded, recorded)).toEqual([]);
    expect(compareBlind(recorded, { ...recorded, "tests/unit/new.spec.ts": { "built-at-runtime": 1 } })).toEqual([
      { file: "tests/unit/new.spec.ts", why: "built-at-runtime", recorded: 0, found: 1 },
    ]);
    expect(compareBlind(recorded, { "tests/unit/known.spec.ts": { "built-at-runtime": 1 } })).toEqual([
      { file: "tests/unit/known.spec.ts", why: "built-at-runtime", recorded: 2, found: 1 },
    ]);
    expect(compareBlind(recorded, {})).toEqual([
      { file: "tests/unit/known.spec.ts", why: "built-at-runtime", recorded: 2, found: 0 },
    ]);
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
