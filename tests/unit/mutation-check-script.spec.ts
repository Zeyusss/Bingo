// The script that checks a mutation happened is itself checked here, because its whole job is to
// stop a silent no-op from reading as a caught bug - and a checker that silently passes would be
// that same failure one layer up.
//
// The two shapes that cost two mutations in one session: an anchor that is not in the file, and a
// replacement that leaves the bytes identical. Both are findings, not passes.
import { spawnSync } from "child_process";
import { mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const ROOT = join(__dirname, "../..");
const FILE = "apps/user-ui/src/context/web-socket-context.tsx";
const SPEC = "tests/unit/chat-socket-url-guard.spec.tsx";

const run = (mutations: any[], ...flags: string[]) => {
  const dir = mkdtempSync(join(tmpdir(), "mutation-check-"));
  const plan = join(dir, "plan.json");
  writeFileSync(plan, JSON.stringify({ mutations }));
  const result = spawnSync("node", ["scripts/mutation-check.js", plan, ...flags], {
    cwd: ROOT,
    encoding: "utf8",
  });
  return { status: result.status, out: `${result.stdout ?? ""}${result.stderr ?? ""}` };
};

it("reports an anchor that is not in the file instead of calling the mutation caught", () => {
  const { status, out } = run(
    [{ name: "not there", file: FILE, find: "this text is not in the file", replace: "", spec: SPEC, expect: [] }],
    "--dry",
  );

  expect(status).toBe(1);
  expect(out).toContain("anchor occurs 0 times");
  expect(out).toContain("the mutation would not have happened");
});

it("reports a replacement that leaves the file identical", () => {
  const { status, out } = run(
    [{ name: "same bytes", file: FILE, find: "if (!socketUrl) {", replace: "if (!socketUrl) {", spec: SPEC, expect: [] }],
    "--dry",
  );

  expect(status).toBe(1);
  expect(out).toContain("byte-identical");
});

it("passes a dry plan whose anchor is real and unique", () => {
  const { status, out } = run(
    [{ name: "real anchor", file: FILE, find: "if (!socketUrl) {", replace: "if (false) {", spec: SPEC, expect: [] }],
    "--dry",
  );

  expect(status).toBe(0);
  expect(out).toContain("anchor ok");
  // The closing line is what a person reads when they run --dry, and it is the difference between
  // "the plan is well formed" and "the guard catches the bug". The old sentence claimed every case
  // was red when no spec had run at all, and nothing pinned either version.
  expect(out).toContain(
    "mutation-check: 1 anchor(s) resolve and 1 write(s) change bytes; no spec was run, so nothing here says a case would red",
  );
});

it("runs the spec, and holds it to the case it names", () => {
  // The real path: the guard is removed, the case must red, and the file must come back.
  const { status, out } = run([
    {
      name: "drop the socket URL guard",
      file: FILE,
      find: "if (!socketUrl) {",
      replace: "if (false) {",
      spec: SPEC,
      expect: ["builds no socket and refreshes nothing when the URL is unset"],
    },
  ]);

  expect(status).toBe(0);
  expect(out).toContain("red on the case");
  // The run's own closing line, pinned the same way: a plan that ran and found nothing red says so
  // in one sentence, and a case that only reads the per-mutation status leaves the summary free to
  // drift away from what happened.
  expect(out).toContain("mutation-check: 1 mutation(s), every anchor matched and every case red");
});

it("calls a red on the wrong case a finding", () => {
  const { status, out } = run([
    {
      name: "right mutation, wrong case",
      file: FILE,
      find: "if (!socketUrl) {",
      replace: "if (false) {",
      spec: SPEC,
      expect: ["a case name that is not in this spec"],
    },
  ]);

  expect(status).toBe(1);
  expect(out).toContain("failed, but not on");
});

// The findings nothing else can reach from the command line: a mutation that changes bytes without
// reding a case, a write that does not land, and a restore that does not put the file back. Each is
// pinned through the injected file operations rather than by trying to make a real disk fail.
const script = require("../../scripts/mutation-check.js");

describe("the findings a plan cannot produce on purpose", () => {
  const mutation = {
    name: "probe",
    file: "apps/user-ui/src/context/web-socket-context.tsx",
    find: "if (!socketUrl) {",
    replace: "if (false) {",
    spec: SPEC,
    expect: [],
  };

  it("reports a mutation that changed bytes and left the spec green", () => {
    let text = "const a = 1;\n";
    const deps = {
      read: () => text,
      write: (_file: string, next: string) => {
        text = next;
      },
      runSpec: () => ({ status: 0, output: "Tests: 5 passed" }),
      dirty: () => false,
    };
    const result = script.checkOne({ ...mutation, find: "1", replace: "2" }, { dry: false, deps });
    expect(result.findings.join("\n")).toContain("stayed green - the mutation survived");
  });

  it("reports a write that did not land on disk", () => {
    const deps = {
      read: () => "const a = 1;\n",
      write: () => {},
      runSpec: () => ({ status: 1, output: "red" }),
      dirty: () => false,
    };
    const result = script.checkOne({ ...mutation, find: "1", replace: "2" }, { dry: false, deps });
    expect(result.findings.join("\n")).toContain("did not change on disk after the write");
  });

  it("reports a file that was not restored", () => {
    let text = "const a = 1;\n";
    const deps = {
      read: () => text,
      // The mutation lands; the restore does not, which is the SIGKILL shape.
      write: (_file: string, next: string) => {
        if (next === "const a = 2;\n") text = next;
      },
      runSpec: () => ({ status: 1, output: "red" }),
      dirty: () => false,
    };
    const result = script.checkOne({ ...mutation, find: "1", replace: "2" }, { dry: false, deps });
    expect(result.findings.join("\n")).toContain("was not restored");
  });
});

it("refuses to start on a file that already carries changes a plan did not make", () => {
  // A run killed between the write and the restore leaves the mutation on disk; starting again
  // would report "anchor occurs 0 times" - a finding about the anchor rather than about the file.
  const deps = { dirty: (file: string) => file === "apps/dirty.ts", read: () => "", write: () => {}, runSpec: () => ({ status: 0, output: "" }) };
  const dirty = script.preflight(
    [{ file: "apps/clean.ts" }, { file: "apps/dirty.ts" }, { file: "apps/dirty.ts" }],
    deps,
  );
  expect(dirty).toEqual(["apps/dirty.ts"]);
});
