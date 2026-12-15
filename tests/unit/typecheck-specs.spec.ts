// The gate is a comparison, not a compile, so the comparison is what these tests
// drive directly. Shelling out to tsc from a unit test would cost half a minute and
// still would not answer the two questions that matter: does an error the baseline
// has never seen fail the step, and does a recorded entry that stopped happening
// fail it too. Both directions are what keep the number honest, and the second is
// the one a plain "run tsc and check it passed" gate cannot express.
const fs = require("node:fs");
const path = require("node:path");

const { audit, compare, memoryLine, normalise, parseErrors, report } = require("../../scripts/typecheck-specs.js");

const ROOT = path.join(__dirname, "../..");
const BASELINE = path.join(ROOT, "tests/typecheck/spec-errors.baseline.json");

type Entry = { file: string; code: string; message: string; count: number };

const baseline: { errors: Entry[] } = JSON.parse(fs.readFileSync(BASELINE, "utf8"));

const entry = (over: Partial<Entry> = {}): Entry => ({
  file: "tests/unit/a.spec.ts",
  code: "TS2322",
  message: "Type 'string' is not assignable to type 'number'.",
  count: 1,
  ...over,
});

// The baseline as tsc would print it: one line per recorded occurrence. Feeding this
// back through audit is the strongest statement the spec can make without a compile -
// the file and the parser agree on every entry.
function asTscOutput(entries: Entry[]): string {
  const lines: string[] = [];
  for (const item of entries) {
    for (let i = 0; i < item.count; i++) lines.push(`${item.file}(${10 + i},3): error ${item.code}: ${item.message}`);
  }
  return lines.join("\n");
}

const kinds = (findings: { kind: string }[]): string[] => findings.map((finding) => finding.kind);

describe("parseErrors", () => {
  it("reads the file, the code and the whole message", () => {
    const [error] = parseErrors("tests/unit/a.spec.ts(4,7): error TS7006: Parameter 'x' implicitly has an 'any' type.");
    expect(error).toEqual({
      file: "tests/unit/a.spec.ts",
      line: 4,
      code: "TS7006",
      message: "Parameter 'x' implicitly has an 'any' type.",
    });
  });

  // A message containing the separator a naive implementation would join on used to
  // turn one entry into two and a passing run into a red one. This is that shape.
  it("keeps a message that contains a pipe whole", () => {
    const [error] = parseErrors(
      "tests/unit/a.spec.ts(4,7): error TS2339: Property 'port' does not exist on type 'string | AddressInfo'.",
    );
    expect(error.message).toBe("Property 'port' does not exist on type 'string | AddressInfo'.");
  });

  // The first cut of this gate recorded one worktree's absolute path inside ten
  // TS7016 messages and then failed on a second checkout of the same commit. A
  // baseline keyed on where the tree happens to live is not a record of the code.
  it("normalises the checkout path out of a message", () => {
    expect(normalise("'/build/Bingo/scripts/x.js' implicitly has an 'any' type.", "/build/Bingo")).toBe(
      "'scripts/x.js' implicitly has an 'any' type.",
    );
  });

  it("ignores prose the compiler prints around the errors", () => {
    expect(parseErrors("Found 2 errors in 2 files.\n\nErrors  Files\n")).toEqual([]);
  });
});

describe("compare", () => {
  it("reports an error the baseline has never seen", () => {
    const { added, fixed } = compare([entry()], { errors: [] });
    expect(added).toHaveLength(1);
    expect(fixed).toEqual([]);
  });

  it("counts occurrences, not just distinct entries", () => {
    const { added } = compare([entry(), entry()], { errors: [entry({ count: 1 })] });
    expect(added).toHaveLength(1);
  });

  it("reports a recorded entry that no longer happens", () => {
    const { added, fixed } = compare([], { errors: [entry({ count: 2 })] });
    expect(added).toEqual([]);
    expect(fixed).toEqual([{ file: entry().file, code: entry().code, message: entry().message, recorded: 2, now: 0 }]);
  });

  it("says nothing when the tree matches the record", () => {
    const { added, fixed } = compare([entry(), entry()], { errors: [entry({ count: 2 })] });
    expect(added).toEqual([]);
    expect(fixed).toEqual([]);
  });
});

describe("audit", () => {
  it("passes when the compiler reports exactly what the baseline records", () => {
    const result = audit({ rootDir: ROOT, output: asTscOutput(baseline.errors), status: 2 });
    expect(result.findings).toEqual([]);
    expect(result.total).toBe(baseline.errors.reduce((sum, item) => sum + item.count, 0));
  });

  it("fails on one error that is not in the baseline", () => {
    const output = `${asTscOutput(baseline.errors)}\ntests/unit/b.spec.ts(1,1): error TS2322: Type 'string' is not assignable to type 'number'.`;
    const result = audit({ rootDir: ROOT, output, status: 2 });
    expect(kinds(result.findings)).toEqual(["NEW_ERROR"]);
    expect(result.findings[0].file).toBe("tests/unit/b.spec.ts");
  });

  it("fails when a recorded entry stops happening, so the number can only come down deliberately", () => {
    const first = baseline.errors[0];
    const output = asTscOutput([{ ...first, count: first.count - 1 }, ...baseline.errors.slice(1)]);
    const result = audit({ rootDir: ROOT, output, status: 2 });
    expect(kinds(result.findings)).toEqual(["STALE_BASELINE"]);
    expect(result.findings[0].file).toBe(first.file);
  });

  // The abort prints no error, so "nothing parsed" must never be read as "nothing
  // wrong". Without this the gate's worst failure mode is its quietest.
  it("fails when the compiler did not finish, even with no errors to compare", () => {
    const result = audit({ rootDir: ROOT, output: "", status: 134 });
    expect(kinds(result.findings)).toContain("COMPILER_DID_NOT_FINISH");
    expect(kinds(result.findings)).toContain("STALE_BASELINE");
  });

  it("does not write the baseline", () => {
    const before = fs.readFileSync(BASELINE, "utf8");
    audit({ rootDir: ROOT, output: `${asTscOutput(baseline.errors)}\ntests/unit/b.spec.ts(1,1): error TS2322: x`, status: 2 });
    expect(fs.readFileSync(BASELINE, "utf8")).toBe(before);
  });

  it("counts errors outside tests/unit without putting them in the comparison", () => {
    const output = `${asTscOutput(baseline.errors)}\napps/api/src/x.ts(1,1): error TS2322: Type 'string' is not assignable to type 'number'.`;
    const result = audit({ rootDir: ROOT, output, status: 2 });
    expect(result.findings).toEqual([]);
    expect(result.outside).toBe(1);
  });
});

describe("the scope a helper error falls in", () => {
  it("compares a tests/helpers error instead of counting it as outside", () => {
    // The gap this closes: the config compiles the helpers, and every gate filtered their
    // errors out as somebody else's comparison when there was nobody else. prisma-double.ts
    // carried four TS2345 errors while every check in the repository said clean.
    const output = `${asTscOutput(baseline.errors)}\ntests/helpers/prisma-double.ts(12,3): error TS2345: Argument of type 'string' is not assignable to parameter of type 'number'.`;
    const result = audit({ rootDir: ROOT, output, status: 2 });
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0].file).toBe("tests/helpers/prisma-double.ts");
    expect(result.outside).toBe(0);
  });
});

describe("the config the check reads", () => {
  it("lists every helper on disk as a root of the program, not only as something a spec dragged in", () => {
    // The include's whole job: tests/helpers is compiled even when nothing imports it. A spec
    // that imports a helper pulls it into the program anyway, so the scope change alone covers
    // every helper that is imported - the include is what covers the directory regardless of
    // who imports what, and a coverage that depends on which specs happen to import which
    // helper is invisible to everyone. This resolves the real config through tsc's own reader
    // rather than parsing the JSON here, and it asserts on the program's roots: trim the include
    // and the helper is no longer a root, so this case reds rather than passing on the import.
    const ts = require("typescript");
    const configPath = path.join(ROOT, "tests/tsconfig.specs.json");
    const read = ts.readConfigFile(configPath, ts.sys.readFile);
    expect(read.error).toBeUndefined();
    const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, path.dirname(configPath));
    const roots = parsed.fileNames.map((file: string) => path.relative(ROOT, file).split(path.sep).join("/"));
    // Every helper on disk, not one of them: naming a single file pins that file and not the
    // directory, so narrowing the glob to helpers/prisma-double.ts would drop the other helpers
    // out of the program without a red - which is the thing the include exists to prevent.
    const onDisk = fs.readdirSync(path.join(ROOT, "tests/helpers")).filter((file: string) => file.endsWith(".ts"));
    expect(onDisk.length).toBeGreaterThan(1);
    for (const file of onDisk) expect(roots).toContain(`tests/helpers/${file}`);
  });
});

describe("report", () => {
  const withOneOutside = () =>
    audit({
      rootDir: ROOT,
      output: `${asTscOutput(baseline.errors)}\napps/api/src/x.ts(1,1): error TS2322: Type 'string' is not assignable to type 'number'.`,
      status: 2,
    });

  const capture = (run: () => void): string[] => {
    const lines: string[] = [];
    const spy = jest.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    });
    try {
      run();
    } finally {
      spy.mockRestore();
    }
    return lines;
  };

  // 279 lines of context in every run is how a team learns to scroll past the part
  // of the log that matters, so the default output is a number and a pointer.
  it("prints the outside count and names the flag, without the list", () => {
    const lines = capture(() => report(withOneOutside()));
    expect(lines.join("\n")).toContain("--list-outside");
    expect(lines.filter((line) => line.startsWith("  outside"))).toEqual([]);
  });

  it("prints the list when the flag is passed", () => {
    const lines = capture(() => report(withOneOutside(), { listOutside: true }));
    expect(lines.filter((line) => line.startsWith("  outside"))).toHaveLength(1);
    expect(lines.join("\n")).toContain("apps/api/src/x.ts");
  });

  it("says ok and returns 0 when nothing is outside and nothing is new", () => {
    const result = audit({ rootDir: ROOT, output: asTscOutput(baseline.errors), status: 2 });
    const lines = capture(() => {
      expect(report(result)).toBe(0);
    });
    expect(lines.join("\n")).toContain("ok");
  });

  it("returns 2 and says NO RESULT first when the compiler did not finish", () => {
    // The crash is the reason the run failed, so it is the first line. The stale entries a
    // killed compiler leaves behind are counted and dropped: printed beside the crash they read
    // as a baseline that moved, and two boxes read that output two different ways on
    // 2026-12-12 - one reported a heap abort, the other 173 stale baseline entries.
    const result = audit({ rootDir: ROOT, output: "", status: 134 });
    let status = -1;
    const lines = capture(() => {
      status = report(result);
    });
    expect(status).toBe(2);
    expect(lines[0]).toContain("NO RESULT");
    expect(lines[0]).toContain("compiler did not finish");
    expect(lines.filter((line) => line.includes("STALE_BASELINE"))).toEqual([]);
    expect(lines.join("\n")).toContain("were dropped rather than printed");
    // The reader's next decision depends on both numbers, so both are printed: the cap this run
    // asked for and the memory the box has. Either alone leaves them guessing.
    expect(lines.join("\n")).toContain("MB total");
  });

  it("names the heap cap it was given and the memory the box has", () => {
    expect(
      memoryLine({ execArgv: ["--max-old-space-size=2048"], totalBytes: 1993 * 1024 * 1024, nodeOptions: "" }),
    ).toBe("2048 MB heap cap on a box with 1993 MB total");
    expect(
      memoryLine({ execArgv: ["--max-old-space-size=4096"], totalBytes: 8192 * 1024 * 1024, nodeOptions: "" }),
    ).toBe("4096 MB heap cap on a box with 8192 MB total");
    // A run with no flag is a different diagnosis, not a zero cap.
    expect(memoryLine({ execArgv: [], totalBytes: 2048 * 1024 * 1024, nodeOptions: "" })).toBe(
      "no --max-old-space-size flag on a box with 2048 MB total",
    );
    // process.execArgv does not carry NODE_OPTIONS, so a cap set there used to read as no cap and
    // point the reader at the box instead of the environment.
    expect(
      memoryLine({
        execArgv: [],
        totalBytes: 1993 * 1024 * 1024,
        nodeOptions: "--max-old-space-size=2048",
      }),
    ).toBe("2048 MB heap cap from NODE_OPTIONS on a box with 1993 MB total");
    expect(
      memoryLine({
        execArgv: ["--max-old-space-size=4096"],
        totalBytes: 1993 * 1024 * 1024,
        nodeOptions: "--max-old-space-size=2048",
      }),
    ).toBe("4096 MB heap cap on a box with 1993 MB total");
  });

  it("returns 1 when there is a finding", () => {
    const result = audit({
      rootDir: ROOT,
      output: `${asTscOutput(baseline.errors)}\ntests/unit/b.spec.ts(1,1): error TS2322: Type 'string' is not assignable to type 'number'.`,
      status: 2,
    });
    capture(() => {
      expect(report(result)).toBe(1);
    });
  });
});
