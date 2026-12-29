// The z-ladder guard's own edges, in the shape the rest of scripts/ is held to: what it measures, and
// what it does when it measures nothing. Row todo-01M9XMWMHWCDMCAA9MATS1EK1T.
//
// The guard answers two questions about the tree - does every full-viewport surface read a rung, and is
// every numeric z a named exception - and until this file existed it answered a third one silently: on a
// tree it could not read at all, both rules were satisfied by an empty population and it printed a clean
// line. That is the difference between "there are no literals outside the ladder" and "I did not look",
// which is the question this row was reopened to ask.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { scan, scanLiterals, main } = require("../../scripts/check-z-ladder");

describe("the z-ladder guard", () => {
  it("reads the tree and finds the population it reports on", () => {
    const result = scan();
    expect(result.files).toBeGreaterThan(0);
    expect(result.overlays).toBeGreaterThan(0);
    // Every surface on a rung and every literal a named exception, which is the tree this row leaves.
    expect(result.findings).toEqual([]);
  });

  it("fails closed when it reads no file, and says that rather than blaming a stale exception", () => {
    const empty = mkdtempSync(join(tmpdir(), "z-ladder-empty-"));
    expect(scan({ root: empty }).files).toBe(0);
    // Both halves are satisfied by nothing: no surface is off a rung and no literal is unlisted.
    expect(scan({ root: empty }).findings).toEqual([]);

    // The exit code alone does not prove this case. An empty read also makes every allow-list entry
    // stale, so the guard went red before this line existed - with "no longer in the tree", which sends a
    // reader to the allow-list instead of to the instrument that measured nothing. The message is what
    // says which failure this is, so the message is what the case asserts.
    const errors: string[] = [];
    const spy = jest.spyOn(console, "error").mockImplementation((line: string) => {
      errors.push(String(line));
    });
    let code: number;
    try {
      code = main({ root: empty, argv: [] });
    } finally {
      spy.mockRestore();
    }
    expect(code).toBe(1);
    expect(errors.join("\n")).toMatch(/no file was read under apps, packages/);
    expect(errors.join("\n")).not.toMatch(/no longer in the tree/);
  });

  it("still reds on a numeric z outside the ladder, so the empty case is not the only thing it can catch", () => {
    const dir = mkdtempSync(join(tmpdir(), "z-ladder-fixture-"));
    mkdirSync(join(dir, "apps", "fixture"), { recursive: true });
    writeFileSync(join(dir, "apps", "fixture", "surface.tsx"), '<div className="z-[123]">a badge</div>\n');

    const literals = scanLiterals({ root: dir });
    expect(literals.findings).toHaveLength(1);
    expect(literals.findings[0].literal).toContain("123");
    expect(main({ root: dir, argv: [] })).toBe(1);
  });

  it("names the file count on a green run, so a green line states its population", () => {
    const lines: string[] = [];
    const spy = jest.spyOn(console, "log").mockImplementation((line: string) => {
      lines.push(String(line));
    });
    try {
      expect(main({ root: join(__dirname, "..", ".."), argv: [] })).toBe(0);
    } finally {
      spy.mockRestore();
    }
    expect(lines.join("\n")).toMatch(/\d+ file\(s\) read under apps, packages/);
  });
});
