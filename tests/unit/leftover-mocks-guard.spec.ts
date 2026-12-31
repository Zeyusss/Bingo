// The guard for the class that cost #3184 two rounds: a count assertion on a mock that survives from one
// case into the next is green with nothing in it. `jest.unit.config.js` sets no `clearMocks`, so a file
// that does not clear its mocks itself is asserting against whatever the case above it left behind.
//
// What this file has to prove, and each case is one of them:
//   - the guard reds the shape it exists for, and names the line;
//   - it reds a property-rooted receiver (`http.delete.toHaveBeenCalledTimes`), which is how the defect
//     actually appeared - the module-level object was the axios double, not a bare `jest.fn()`;
//   - it does NOT red the three ways a file can legitimately be clean: `jest.clearAllMocks()` in a
//     beforeEach, `mockClear()` on the receiver, and a receiver declared inside the case;
//   - it does NOT red the false positive a sweep of the real tree found, which is the condition that
//     decides whether this guard survives contact with a lane: `log-viewer-socket-lifecycle.spec.tsx`
//     declares `let errorSpy` at module scope and assigns it a fresh `jest.spyOn` in a top-level
//     beforeEach. A guard that reds a correct file gets switched off, which is worse than the sweep.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { analyse } = require("../../scripts/check-leftover-mocks") as {
  analyse: (file: string, text: string) => { file: string; line: number; receiver: string; call: string }[];
};

const spec = (body: string) => body.trim().split("\n").map((line) => line.replace(/^\s{4}/, "")).join("\n");

it("reds a count assertion on a module-scope mock, and names the line", () => {
  const findings = analyse(
    "tests/unit/example.spec.ts",
    spec(`
      const http = { delete: jest.fn() };

      it("first", () => {
        http.delete("/x");
      });

      it("second", () => {
        expect(http.delete).toHaveBeenCalledTimes(1);
      });
    `),
  );

  expect(findings).toHaveLength(1);
  // The line, not only the count: a finding a reader cannot find is a finding they will not fix.
  expect(findings[0].line).toBe(8);
  expect(findings[0].receiver).toBe("http");
  expect(findings[0].call).toBe("toHaveBeenCalledTimes");
});

it("reds a receiver that is a property of a module-scope object, which is how the defect appeared", () => {
  const findings = analyse(
    "tests/unit/example.spec.tsx",
    spec(`
      jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
        __esModule: true,
        default: { get: jest.fn(), delete: jest.fn() },
      }));

      import axiosInstance from "apps/user-ui/src/utils/axiosInstance";

      const http = axiosInstance as any;

      it("second", () => {
        expect(http.delete).toHaveBeenCalledTimes(1);
      });
    `),
  );

  expect(findings.map((finding) => finding.receiver)).toEqual(["http"]);
});

it("accepts a file that clears every mock between cases", () => {
  const findings = analyse(
    "tests/unit/example.spec.ts",
    spec(`
      const http = { delete: jest.fn() };

      beforeEach(() => {
        jest.clearAllMocks();
      });

      it("second", () => {
        expect(http.delete).toHaveBeenCalledTimes(1);
      });
    `),
  );

  expect(findings).toEqual([]);
});

it("accepts a receiver cleared on its own, and one declared inside the case", () => {
  const clearedOnItsOwn = analyse(
    "tests/unit/example.spec.ts",
    spec(`
      const http = { delete: jest.fn() };

      it("second", () => {
        http.delete.mockClear();
        expect(http.delete).toHaveBeenCalledTimes(1);
      });
    `),
  );
  expect(clearedOnItsOwn).toEqual([]);

  const insideTheCase = analyse(
    "tests/unit/example.spec.ts",
    spec(`
      it("second", () => {
        const http = { delete: jest.fn() };
        expect(http.delete).toHaveBeenCalledTimes(1);
      });
    `),
  );
  expect(insideTheCase).toEqual([]);
});

it("accepts the file that re-creates its module-scope spy in a beforeEach", () => {
  // The real file, read rather than modelled: this is the false positive the sweep of the tree found,
  // and the guard is only usable if it stays quiet on it.
  const file = "tests/unit/log-viewer-socket-lifecycle.spec.tsx";
  const findings = analyse(file, fs.readFileSync(path.join(__dirname, "../..", file), "utf8"));
  expect(findings).toEqual([]);
  // And the property is real: the file does assert on that spy, so the case above is not passing on a
  // file that simply has no count assertions in it.
  const text = fs.readFileSync(path.join(__dirname, "../..", file), "utf8");
  expect(text).toMatch(/expect\(errorSpy\)\.toHaveBeenCalledTimes\(/);
  // And the arm that keeps it clean is the re-creation, proved on a source small enough to read: the
  // same file with the assignment taken out is a finding, so the guard is relying on the beforeEach
  // rather than on something else in the file happening to satisfy it.
  const recreated = spec(`
    let spy: any;
    beforeEach(() => {
      spy = jest.spyOn(console, "error");
    });
    it("second", () => {
      expect(spy).toHaveBeenCalledTimes(1);
    });
  `);
  expect(analyse("tests/unit/example.spec.ts", recreated)).toEqual([]);
  const notRecreated = recreated.replace(/^.*spy = jest\.spyOn.*$/m, "");
  expect(analyse("tests/unit/example.spec.ts", notRecreated).map((finding) => finding.receiver)).toEqual(["spy"]);
});

it("refuses when a declaration matches no finding, rather than printing it and exiting 0", () => {
  // The one day the allowance matters: a declared site is fixed, the entry is stale, and the guard has
  // to say so with a code and not only with a line. Reproduced end to end rather than reasoned: the
  // script is copied into a root of its own and run there, so this asserts the exit code a CI step
  // reads, which is the half the first version got wrong - it printed all three "matches no finding"
  // lines and exited 0, because the final `process.exit(<expression>)` overwrote the code.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "leftover-mocks-"));
  fs.mkdirSync(path.join(dir, "scripts"), { recursive: true });
  fs.copyFileSync(path.join(__dirname, "../../scripts/check-leftover-mocks.js"), path.join(dir, "scripts/check-leftover-mocks.js"));
  fs.symlinkSync(path.join(__dirname, "../../node_modules"), path.join(dir, "node_modules"));
  fs.mkdirSync(path.join(dir, "tests/unit"), { recursive: true });
  fs.writeFileSync(path.join(dir, "tests/unit/clean.spec.ts"), 'it("x", () => {\n  expect(1).toBe(1);\n});\n');

  const run = spawnSync(process.execPath, ["scripts/check-leftover-mocks.js"], { cwd: dir, encoding: "utf8" });

  expect(run.stderr).toContain("matches no finding");
  expect(run.status).toBe(1);
  // The clean spec is not a finding, so the exit is the allowance's alone: a run that read the fixture
  // and found nothing but a stale declaration is still a refusal.
  expect(run.stdout).toContain("0 finding(s) in 1 spec file(s)");

  // And a root the walk cannot read is still exit 2 rather than 1, so the two refusals stay distinct.
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), "leftover-mocks-empty-"));
  const blank = spawnSync(process.execPath, ["scripts/check-leftover-mocks.js", "--root", empty], { cwd: dir, encoding: "utf8" });
  expect(blank.status).toBe(2);
});
