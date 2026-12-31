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

  // The surface is the element's opening tag, not the line its class string sits on. The migration
  // that put this tree on rungs added `style={{ zIndex: LAYER.x }}` lines of their own, so a guard
  // that reads one line counts those surfaces and never looks at their z - 15 of the 39 it counted
  // at #2877's head had their z somewhere else. These cases are that shape, both ways.
  const surfaceRoot = (body: string) => {
    const dir = mkdtempSync(join(tmpdir(), "z-ladder-surface-"));
    mkdirSync(join(dir, "apps", "fixture"), { recursive: true });
    writeFileSync(join(dir, "apps", "fixture", "surface.tsx"), body);
    return dir;
  };

  it("reads a z written on the next line, and reds when that z is a raw number", () => {
    // The mutation #2877 shipped green: the same surface, the rung replaced by a literal on its own
    // line. The finding names the line the number is on, not the line the class is on - a message
    // pointing at the className would send a reader to a line that is fine.
    const dir = surfaceRoot(
      [
        "<div",
        '  className="fixed inset-0 bg-black/50"',
        "  style={{ zIndex: 50 }}",
        ">",
        "  <span>hi</span>",
        "</div>",
        "",
      ].join("\n"),
    );
    const result = scan({ root: dir });
    expect(result.overlays).toBe(1);
    expect(result.read).toBe(1);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0].kind).toBe("numeric");
    expect(result.findings[0].line).toBe(3);
    expect(result.findings[0].text).toContain("zIndex: 50");
  });

  it("is green on the same surface when the next line reads a rung", () => {
    const dir = surfaceRoot(
      [
        "<div",
        '  className="fixed inset-0 bg-black/50"',
        "  style={{ zIndex: LAYER.modal }}",
        ">",
        "  <span>hi</span>",
        "</div>",
        "",
      ].join("\n"),
    );
    const result = scan({ root: dir });
    expect(result.overlays).toBe(1);
    expect(result.read).toBe(1);
    expect(result.findings).toEqual([]);
  });

  it("does not read an arrow function's `=>` as the end of the tag, so a rung below it is still this surface's", () => {
    // `closesTag` refuses a line ending in `=>` for one reason: a props block that opens a handler
    // there has not closed the element, and the `>` it ends with is the arrow's, not the tag's.
    // Without that half the span stops on the handler line and the rung written below it belongs to
    // nobody - the false positive this row was filed about, one line further down. None of the 46
    // surfaces in the tree carries a line ending in `=>` today, which is why this shape is a fixture
    // and why the clause had no case until now: the tree cannot pin a line it does not contain.
    const dir = surfaceRoot(
      [
        "<div",
        '  className="fixed inset-0 bg-black/50"',
        "  onClick={() =>",
        "    close()",
        "  }",
        "  style={{ zIndex: LAYER.modal }}",
        ">",
        "  <span>hi</span>",
        "</div>",
        "",
      ].join("\n"),
    );
    const result = scan({ root: dir });
    expect(result.overlays).toBe(1);
    expect(result.read).toBe(1);
    expect(result.findings).toEqual([]);
  });

  it("reads a tag that closes mid-line as closed, so a child's rung is not the surface's", () => {
    // The rule required the line to END at the `>`. A tag that closes and carries its first child on
    // the same line therefore never closed at its own line, the span walked into the children, and
    // the first rung it met was the child's - a surface with no rung of its own read as on a rung.
    // Measured on this fixture before the change: the base rule said `no-rung` on the outer surface,
    // the line-ending rule said nothing at all. Latent on the tree - none of the 46 closes mid-line
    // today - and a red turned green is the direction nobody looks at again.
    const dir = surfaceRoot(
      [
        '<div className="fixed inset-0 bg-black/50">{children}',
        "  {items.length > 0 && (",
        "    <div style={{ zIndex: LAYER.modal }}>inner</div>",
        "  )}",
        "</div>",
        "",
      ].join("\n"),
    );
    const result = scan({ root: dir });
    expect(result.overlays).toBe(1);
    expect(result.read).toBe(1);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0].kind).toBe("no-rung");
    expect(result.findings[0].line).toBe(1);
  });

  it("reads a rung written above the className line, because the tag starts there and not at the class", () => {
    // The span started at the className line, so a rung written above it was outside the tag this
    // pass read and the surface was reported as having none. 15 of the 46 surfaces at this head
    // carry text above their className line and three of those lines are real attributes.
    const dir = surfaceRoot(
      [
        "<div",
        "  style={{ zIndex: LAYER.modal }}",
        '  className="fixed inset-0 bg-black/50"',
        ">",
        "  <span>hi</span>",
        "</div>",
        "",
      ].join("\n"),
    );
    const result = scan({ root: dir });
    expect(result.overlays).toBe(1);
    expect(result.read).toBe(1);
    expect(result.findings).toEqual([]);
  });

  it("does not read a `>` inside a quoted attribute as the end of the tag", () => {
    // The other half of the same read: a `>` in a title attribute is punctuation inside a string, not
    // the tag's close, and counting it closed the tag one line above the rung and reported the
    // surface as having none. Pinned because `covers` now says quoted strings are handled.
    const dir = surfaceRoot(
      [
        "<div",
        '  className="fixed inset-0 bg-black/50"',
        '  title="a > b"',
        "  style={{ zIndex: LAYER.modal }}",
        ">",
        "  <span>hi</span>",
        "</div>",
        "",
      ].join("\n"),
    );
    const result = scan({ root: dir });
    expect(result.overlays).toBe(1);
    expect(result.read).toBe(1);
    expect(result.findings).toEqual([]);
  });

  it("counts a surface it could not read to the end of its tag as unread, not as on a rung", () => {
    // A tag longer than the window is the shape a text read cannot finish. It is counted and it is
    // reported: the sentence "every one on a rung" must never be printed about a surface this pass
    // stopped reading part-way through.
    const dir = surfaceRoot(
      [
        "<div",
        '  className="fixed inset-0 bg-black/50"',
        ...Array.from({ length: 14 }, (_, i) => `  data-prop${i}={${i}}`),
        ">",
        "</div>",
        "",
      ].join("\n"),
    );
    const result = scan({ root: dir });
    expect(result.overlays).toBe(1);
    expect(result.read).toBe(0);
    expect(result.unread).toBe(1);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0].kind).toBe("unread");
  });

  it("says how many surfaces it read, not only how many it counted", () => {
    const lines: string[] = [];
    const spy = jest.spyOn(console, "log").mockImplementation((line: string) => {
      lines.push(String(line));
    });
    try {
      expect(main({ root: join(__dirname, "..", ".."), argv: [] })).toBe(0);
    } finally {
      spy.mockRestore();
    }
    expect(lines.join("\n")).toMatch(/\d+ full-viewport surface\(s\), \d+ of them read, every one read on a rung/);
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
