// The harness's own rule, pinned by cases: a site the pass cannot read is a refusal with its file
// and line and exit 3, never a silent skip. A scan that drops what it does not understand reports a
// smaller number and reads as coverage, which is the failure this whole row is about.
//
// Both passes are run through the command line the way the gate would run them, so the cases measure
// the exit code and the printed classification rather than an exported function's opinion.
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(__dirname, "../../scripts/check-claim-scans.js");
const FIXTURES = join(__dirname, "../claim-scans/fixtures");
const RAISE = "apps/order-service/src/utils/order-refund-record.ts";

type Run = { code: number; out: string };

const run = (args: string[]): Run => {
  try {
    return { code: 0, out: execFileSync("node", [SCRIPT, ...args], { encoding: "utf8" }) };
  } catch (error: any) {
    return { code: error.status ?? -1, out: String(error.stdout ?? "") };
  }
};

// A root the pass can be pointed at, holding the files the case needs at paths the pass knows how
// to find. The resolver's cases need two files with the same basename, which is why this takes a map
// rather than one file.
const rootWithFiles = (files: Record<string, string>) => {
  const root = mkdtempSync(join(tmpdir(), "claim-scans-"));
  for (const [file, text] of Object.entries(files)) {
    const full = join(root, file);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, text);
  }
  return root;
};

const rootWith = (file: string, text: string) => rootWithFiles({ [file]: text });

const raiseSource = () => readFileSync(join(__dirname, "../../", RAISE), "utf8");

describe("the harness refuses what it cannot read", () => {
  it("exits 3, not 0, on a citation whose file is not in the tree", () => {
    const { code, out } = run(["--pass", "citations", "--root", FIXTURES]);
    expect(code).toBe(3);
    expect(out).toContain("REFUSED");
    expect(out).toContain("ghost-file.ts:10");
  });

  it("reports the stale citation it did read as a finding, beside the refusal", () => {
    const { out } = run(["--pass", "citations", "--root", FIXTURES]);
    expect(out).toContain("FINDING");
    expect(out).toContain("settleMarkerFloor");
  });

  it("is clean on a root where every citation carries the token its sentence names", () => {
    const root = rootWith("cited.ts", "// the floor is `settleMarkerFloor` at ./target.ts:2\n");
    writeFileSync(join(root, "target.ts"), "// nothing\nconst settleMarkerFloor = 0;\n");
    const { code, out } = run(["--pass", "citations", "--root", root]);
    expect({ code, out: out.trim().split("\n").pop() }).toEqual({ code: 0, out: expect.stringContaining("1 clean") });
  });
});

describe("the four refusal kinds are four different answers", () => {
  const SHARED = "// the guard is `sharedGuard` at shared.ts:1\n";

  it("refuses a shared basename that names nothing, as the comment's problem", () => {
    const root = rootWithFiles({
      "a/shared.ts": "const first = 1;\n",
      "b/shared.ts": "const second = 2;\n",
      "citing.ts": "// the guard is at shared.ts:1\n",
    });
    const { code, out } = run(["--pass", "citations", "--root", root]);
    expect(code).toBe(3);
    expect(out).toContain("ambiguous-no-token 1");
  });

  it("refuses a shared basename when more than one candidate carries the named identifier", () => {
    const root = rootWithFiles({
      "a/shared.ts": "const sharedGuard = 1;\n",
      "b/shared.ts": "const sharedGuard = 2;\n",
      "citing.ts": SHARED,
    });
    const { code, out } = run(["--pass", "citations", "--root", root]);
    expect(code).toBe(3);
    expect(out).toContain("ambiguous-resolvable 1");
  });

  it("resolves a shared basename when exactly one candidate carries the named identifier", () => {
    const root = rootWithFiles({
      "a/shared.ts": "const other = 1;\n",
      "b/shared.ts": "const sharedGuard = 2;\n",
      "citing.ts": SHARED,
    });
    const { code, out } = run(["--pass", "citations", "--root", root]);
    expect(code).toBe(0);
    expect(out).toContain("1 clean");
  });

  it("refuses a line past the end of a file that exists", () => {
    const root = rootWithFiles({
      "target.ts": "const settleMarkerFloor = 0;\n",
      "citing.ts": "// the floor is `settleMarkerFloor` at ./target.ts:99\n",
    });
    const { code, out } = run(["--pass", "citations", "--root", root]);
    expect(code).toBe(3);
    expect(out).toContain("out-of-range 1");
  });
});

describe("the harness loads the file it scans", () => {
  // The proof that was asked for was a `throw` at the top of the file under scan. That proves
  // nothing here, and the reason is worth writing down rather than faking: this pass reads text and
  // never executes the file, so a `throw` on line one changes no answer. The equivalent proof is a
  // marker in the text the pass must see, and there are two of them below - the declaration removed
  // (the pass must refuse rather than answer clean) and the marker dropped from the condition (the
  // pass must find it). A stale root or a cached read fails both.
  it("refuses rather than answering clean when the declaration it scans for is gone", () => {
    const without = raiseSource()
      .split("\n")
      .filter((line) => !line.includes("export const raiseRefundedMinorToTotal ="))
      .join("\n");
    expect(without).not.toBe(raiseSource());
    const root = rootWith(RAISE, without);
    const { code, out } = run(["--pass", "raise", "--root", root]);
    expect(code).toBe(3);
    expect(out).toContain("REFUSED");
    expect(out).toContain("no declaration of raiseRefundedMinorToTotal");
  });

  it("is clean on the real tree, with one return in subject", () => {
    const { code, out } = run(["--pass", "raise"]);
    expect(code).toBe(0);
    expect(out).toContain("1 site(s) in subject");
  });

  it("reds when the marker leaves the two-condition return", () => {
    const source = raiseSource().replace(
      "if (differenceMinor === 0 && movedMinor === 0) return",
      "if (differenceMinor === 0) return",
    );
    expect(source).not.toBe(raiseSource());
    const root = rootWith(RAISE, source);
    const { code, out } = run(["--pass", "raise", "--root", root]);
    expect(code).toBe(1);
    expect(out).toContain("without requiring the marker at the total");
  });
});
