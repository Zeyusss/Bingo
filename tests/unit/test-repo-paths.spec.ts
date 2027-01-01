// The parser behind scripts/check-test-repo-paths.js, driven on the lines it has to read.
//
// The guard asks that every repo path a spec names as a literal exists. Its first parser read every
// string literal on a line and tried each suffix of them as a path, so a line that reads one file and
// asserts on another claimed the asserted one too - a phantom. And a `join(` the parser could not
// finish was skipped in silence, which is a pass reporting clean over a shape it never read.
//
// Both are pinned here: the claim is the literals of the call that reads, not of the line, and a
// shape the pass cannot parse is refused rather than dropped.
const { classifyLine, joinArguments, literalClaims, main } = require("../../scripts/check-test-repo-paths") as {
  classifyLine: (line: string) => { claims: string[]; unreadable: string | null };
  joinArguments: (line: string) => { args: string | null }[];
  literalClaims: (line: string, file: string, helpers?: string[], lists?: string[][]) => string[];
  main: (options?: {
    root?: string;
    floors?: { distinct: { count: number; date: string; why: string }; sites: { count: number; date: string; why: string } };
    unparseable?: { file: string; shape: string; why: string }[];
    fixtureText?: { file: string; lines: number; why: string }[];
  }) => number;
};
const READ = "read" + "FileSync";
const JOIN = "jo" + "in";
const fs = require("fs");
const os = require("os");
const path = require("path");

const SPEC = "tests/unit/some.spec.ts";

describe("the paths a line claims", () => {
  it("claims the path a read joins from the repo root", () => {
    const line = 'const source = readFileSync(join(ROOT, "scripts", "check-attribution-names.js"), "utf8");';
    expect(classifyLine(line).claims).toEqual(["scripts/check-attribution-names.js"]);
  });

  it("does not claim a path the same line only asserts on", () => {
    // The phantom: the read is one file, the assertion names another, and the first parser asked
    // whether the *line* named the root - so `scripts/gone.js` was claimed by a line that never read
    // it, and a rename of a file a case only asserts about became a finding against that case.
    const line = 'expect(readFileSync(join(ROOT, "scripts", "check-attribution-names.js"), "utf8")).toContain("scripts/gone.js");';
    // The read is a call of its own, so the segment pass still claims the file it reads...
    expect(classifyLine(line).claims).toEqual(["scripts/check-attribution-names.js"]);
    // ...and the path the matcher names is claimed by nothing.
    expect(literalClaims(line, SPEC)).toEqual([]);
    // And the read itself is still claimed, because it is a call of its own inside the assertion:
    // the segment pass reads the join, which the assertion's parentheses do not hide.
    expect(classifyLine('expect(readFileSync(join(ROOT, "scripts", "one.js"), "utf8")).toContain("x");').claims).toEqual([
      "scripts/one.js",
    ]);
  });

  it("still claims a path handed to a spawn or read through an object, which is not an assertion", () => {
    // The fallback the phantom rule must not remove: a script path passed to spawnSync, and a path
    // inside an object a same-file helper reads. Neither is an assertion, so both are claims.
    expect(literalClaims('const run = spawnSync(process.execPath, ["scripts/typecheck-changed-specs.js", "--files", bad], { cwd: ROOT });', SPEC)).toEqual([
      "scripts/typecheck-changed-specs.js",
    ]);
    expect(literalClaims('const cart = handlerSourceOf({ file: "apps/product-service/src/routes/cart.routes.ts", handler: "addToCart" }, ROOT);', SPEC)).toEqual([
      "apps/product-service/src/routes/cart.routes.ts",
    ]);
  });

  it("reads one call's literals and not the next call's", () => {
    // Two joins on one line, which is how a case reads two files at once.
    const line = 'const [a, b] = [readFileSync(join(ROOT, "scripts", "one.js"), "utf8"), readFileSync(join(ROOT, "scripts", "two.js"), "utf8")];';
    expect(classifyLine(line).claims).toEqual(["scripts/one.js", "scripts/two.js"]);
  });

  it("splits a line into its calls, which is what makes the claim per-call", () => {
    // The primitive the fix rests on: two joins on one line are two calls, and each carries its own
    // arguments - the first parser had one flat list of every literal on the line.
    const line = 'const [a, b] = [join(ROOT, "scripts", "one.js"), join(ROOT, "scripts", "two.js")];';
    const calls = joinArguments(line);
    expect(calls).toHaveLength(2);
    expect(calls[0].args).toContain('"one.js"');
    expect(calls[0].args).not.toContain("two.js");
    expect(calls[1].args).toContain('"two.js"');
  });

  it("does not claim a join from a directory a case made", () => {
    // `join(root, ...)` on a mkdtemp directory is a fixture being written, not a path being read.
    const line = 'writeFileSync(join(root, "apps", "planted.ts"), "// planted");';
    expect(classifyLine(line).claims).toEqual([]);
  });
});

describe("the shapes the pass cannot parse", () => {
  it("refuses a join whose arguments do not close on the line", () => {
    const line = 'const source = readFileSync(join(ROOT, "scripts", "check-attribution-names.js"';
    const verdict = classifyLine(line);
    expect(verdict.claims).toEqual([]);
    expect(verdict.unreadable).toContain("do not close on this line");
  });

  it("refuses a join carrying a template with an interpolation", () => {
    // The path is assembled from a table, so no complete literal exists to check. Refused rather
    // than skipped: a shape the pass cannot read must not produce a clean verdict.
    const line = 'const source = readFileSync(join(ROOT, `apps/${app}/src/main.ts`), "utf8");';
    const verdict = classifyLine(line);
    expect(verdict.claims).toEqual([]);
    expect(verdict.unreadable).toContain("template with an interpolation");
  });

  it("keeps the two calls apart when only one of them is unparseable", () => {
    const line = 'const [a, b] = [readFileSync(join(ROOT, "scripts", "one.js"), "utf8"), readFileSync(join(ROOT, `apps/${app}/x.ts`), "utf8")];';
    expect(classifyLine(line).unreadable).toContain("template with an interpolation");
  });
});

describe("the run", () => {
  it("reads the tree clean, with every declared shape still in it", () => {
    // The wiring and the register in one assertion: a shape that is not declared fails the run, and
    // a declared shape that has stopped appearing fails it too. Captured, because the run prints.
    const write = console.log;
    const writeError = console.error;
    let out = "";
    console.log = (line: string) => { out += `${line}\n`; };
    console.error = (line: string) => { out += `${line}\n`; };
    let status: number;
    try {
      status = main();
    } finally {
      console.log = write;
      console.error = writeError;
    }
    expect(status).toBe(0);
    expect(out).toContain("distinct path(s) named by");
    expect(out).toContain("all present");
    // The lines a case carries as text are counted and declared rather than passed over in
    // silence: nine in this spec, and the register in scripts/check-test-repo-paths.js holds each
    // file's count and fails the run when one moves either way. The count is part of the case so a
    // register that stops counting - the defect this replaced - reds here.
    expect(out).toContain("not read as claims: 25 line(s) in 5 file(s)");
    // And the comment branch is reachable: five call-shaped tokens sit inside comments in the tree.
    // A pass that matches on comment-stripped text instead of on the file cannot see them, which is
    // how the branch printed a sentence it could never make true.
    expect(out).toContain("prose, not reads: 5 call-shaped token(s)");
  }, 60000);
});

describe("the per-call rule, driven over a fixture tree", () => {
  const capture = (run: () => number) => {
    const write = console.log;
    const writeError = console.error;
    let text = "";
    console.log = (line: string) => {
      text += `${line}\n`;
    };
    console.error = (line: string) => {
      text += `${line}\n`;
    };
    let status: number;
    try {
      status = run();
    } finally {
      console.log = write;
      console.error = writeError;
    }
    return { status, text };
  };

  it("claims the real read on a line that also carries a fixture, and counts the line", () => {
    // The difference between the per-call rule existing and the per-call rule being enforced. With
    // `if (carried > 0) return;` - the per-line answer the first cut had - this run resolves 0 distinct
    // paths and exits 2, so the case reds on the wiring rather than on the predicate.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "repo-paths-"));
    fs.mkdirSync(path.join(root, "tests/unit"), { recursive: true });
    fs.mkdirSync(path.join(root, "scripts"), { recursive: true });
    fs.writeFileSync(path.join(root, "scripts/real-one.js"), "const x = 1;\n");
    fs.writeFileSync(
      path.join(root, "tests/unit/probe.spec.ts"),
      [
        'import fs from "fs";',
        'import path from "path";',
        'const ROOT = path.resolve(__dirname, "../..");',
        // One line: a real read, then a fixture string carrying a call of its own. The names are
        // assembled rather than spelled, so this spec does not carry a read-shaped line of its own -
        // the same reason `READ` exists in tests/unit/spec-text-reads.spec.ts.
        `const mixed = fs.${READ}(${JOIN}(ROOT, "scripts", "real-one.js"), "utf8") + '${READ}("scripts/carried.js", "utf8")';`,
        "expect(mixed).toBeTruthy();",
      ].join("\n"),
    );
    const { status, text } = capture(() =>
      main({
        root,
        floors: {
          distinct: { count: 1, date: "fixture", why: "the one path the case reads" },
          sites: { count: 1, date: "fixture", why: "the one claim the case makes" },
        },
        unparseable: [],
        fixtureText: [{ file: "tests/unit/probe.spec.ts", lines: 1, why: "the fixture the case carries" }],
      }),
    );
    expect(status).toBe(0);
    expect(text).toContain("1 distinct path(s) named by 1 claim(s)");
    expect(text).toContain("not read as claims: 1 line(s) in 1 file(s)");
    // The carried path is not a claim, so it is not named anywhere in the report.
    expect(text).not.toContain("carried.js");
  });
});
