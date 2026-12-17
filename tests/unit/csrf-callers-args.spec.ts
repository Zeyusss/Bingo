/**
 * The csrf caller scan must not be turned into an empty one by a flag.
 *
 * `scripts/check-csrf-callers.js` took `process.argv[2]` as the repo root, so `--strict` was read
 * as a path: the walk found nothing under a directory named "--strict", printed "0 of 0 files under
 * apps read" and exited 0. CI passes no arguments, so nothing was red and the defect was invisible
 * from the place that runs it - a guard that can read nothing and pass is worse than no guard,
 * because it is counted as coverage.
 *
 * These cases run the script rather than its parse function, because the bug was in the wiring
 * between the two: a unit test of a parser that the entry point does not call would have passed on
 * the broken script.
 */
import { execFileSync } from "child_process";
import path from "path";

const root = path.resolve(__dirname, "../..");
const script = path.join(root, "scripts/check-csrf-callers.js");

const run = (args: string[]): { code: number; out: string } => {
  try {
    const out = execFileSync(process.execPath, [script, ...args], { cwd: root, encoding: "utf8" });
    return { code: 0, out };
  } catch (error: any) {
    return { code: error.status ?? -1, out: `${error.stdout ?? ""}${error.stderr ?? ""}` };
  }
};

const filesRead = (out: string): string => (out.match(/(\d+) of (\d+) files under apps/) ?? ["", "?", "?"])[0];

describe("the csrf caller scan's arguments", () => {
  it("reads the same files with --strict as it does with no arguments", () => {
    const bare = run([]);
    const strict = run(["--strict"]);

    expect(bare.code).toBe(0);
    expect(strict.code).toBe(0);
    // The defect in one line: before this, `--strict` answered "0 of 0 files under apps read".
    expect(filesRead(strict.out)).toBe(filesRead(bare.out));
    expect(filesRead(bare.out)).not.toMatch(/^0 of 0/);
  });

  it("refuses a flag it does not know instead of reading it as a path", () => {
    const unknown = run(["--nonsense"]);

    expect(unknown.code).not.toBe(0);
    expect(unknown.out).toContain("unknown flag --nonsense");
  });
});
