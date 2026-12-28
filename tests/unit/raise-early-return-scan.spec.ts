// The scan that holds `raiseRefundedMinorToTotal`'s early return to both of its questions.
//
// The row is not "does the scan exist" - it is that simplifying the return to the column alone
// makes it red. So every case below builds its subject by editing the real source, and asserts the
// edit landed before it asserts what the scan says about it: a `replace` that matched nothing would
// otherwise hand the scan the healthy file and pass as a green gate over a mutation nobody made.
import { spawnSync } from "child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ROOT = path.join(__dirname, "..", "..");
const SCRIPT = path.join(ROOT, "scripts", "check-raise-early-return.js");
const SOURCE = path.join(ROOT, "apps", "order-service", "src", "utils", "order-refund-record.ts");
const BOTH = "if (differenceMinor === 0 && movedMinor === 0) return { ok: true, refundedTotal: recorded };";

const run = (args: string[]) =>
  spawnSync(process.execPath, [SCRIPT, ...args], { cwd: ROOT, encoding: "utf8" });

const withSource = (replace: (source: string) => string) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "raise-early-"));
  const copy = path.join(dir, "order-refund-record.ts");
  const source = fs.readFileSync(SOURCE, "utf8");
  const edited = replace(source);
  expect(edited).not.toBe(source);
  fs.writeFileSync(copy, edited);
  return copy;
};

it("passes on the tree: the early return asks both questions", () => {
  const result = run([]);

  expect(result.status).toBe(0);
  // The count is part of the clean line: a pass that read one return is not the same
  // statement as a pass that read none, and the output has to say which it was.
  expect(result.stdout).toContain("1 early return(s) read");
  expect(result.stdout).toContain("differenceMinor and movedMinor");
});

it("reds when the return is simplified to the column alone, and names the line it read", () => {
  const copy = withSource((source) => {
    expect(source).toContain(BOTH);
    return source.replace(BOTH, "if (differenceMinor === 0) return { ok: true, refundedTotal: recorded };");
  });

  const result = run(["--file", copy]);

  expect(result.status).toBe(1);
  expect(result.stdout).toContain("RAISE1");
  // The condition it read, and the side that is missing - not a message about the file.
  expect(result.stdout).toContain("does not name movedMinor");
  expect(result.stdout).toContain("if (differenceMinor === 0)");
  expect(result.stdout).toMatch(/order-refund-record\.ts:\d+/);
});

it("reds when the guard is removed entirely, naming the line it could not classify", () => {
  const copy = withSource((source) => {
    expect(source).toContain(BOTH);
    return source.replace(BOTH, "return { ok: true, refundedTotal: recorded };");
  });

  const result = run(["--file", copy]);

  expect(result.status).toBe(1);
  expect(result.stdout).toContain("RAISE2");
  expect(result.stdout).toContain("has no enclosing `if`, so nothing guards it");
  expect(result.stdout).toMatch(/order-refund-record\.ts:\d+/);
});

// The anchor, from both sides. The write is found by its statement, `orders.updateMany(`,
// not by the bare word: a comment above the return that mentions an updateMany used to end
// the early-return region early, and the scan then read zero returns and printed clean over
// the defect it exists to catch.
const WITH_COMMENT = "  // The write below is an updateMany on the orders delegate.\n";

it("still reads the return when a comment above it mentions updateMany", () => {
  const copy = withSource((source) => {
    expect(source).toContain(BOTH);
    return source.replace(BOTH, `${WITH_COMMENT}  ${BOTH}`);
  });

  const result = run(["--file", copy]);

  expect(result.status).toBe(0);
  expect(result.stdout).toContain("1 early return(s) read");
});

it("reds on the line when that same comment sits above a one-sided return", () => {
  const copy = withSource((source) => {
    expect(source).toContain(BOTH);
    return source.replace(
      BOTH,
      `${WITH_COMMENT}  if (differenceMinor === 0) return { ok: true, refundedTotal: recorded };`,
    );
  });

  const result = run(["--file", copy]);

  expect(result.status).toBe(1);
  expect(result.stdout).toContain("RAISE1");
  expect(result.stdout).toContain("does not name movedMinor");
  expect(result.stdout).not.toContain("clean");
});

it("reds when the region holds no early return at all, naming the write it anchored on", () => {
  const copy = withSource((source) => {
    expect(source).toContain(BOTH);
    return source.replace(BOTH, "  // nothing to do here any more\n");
  });

  const result = run(["--file", copy]);

  expect(result.status).toBe(1);
  expect(result.stdout).toContain("RAISE0");
  expect(result.stdout).toContain("holds no `return { ok: true }`");
  expect(result.stdout).toContain("orders.updateMany(");
});

// The anchor is the tree, not the text. This is the shape the landing hand measured: a
// comment above the return naming the call by its full name red correct code while the
// anchor was a string match, and a guard that reds on a comment is a guard the next
// person disables.
it("stays clean when a comment above the return names orders.updateMany( itself", () => {
  const copy = withSource((source) => {
    expect(source).toContain(BOTH);
    return source.replace(
      BOTH,
      `  // The write below is an orders.updateMany( on the delegate.\n  ${BOTH}`,
    );
  });

  const result = run(["--file", copy]);

  expect(result.status).toBe(0);
  expect(result.stdout).toContain("1 early return(s) read");
});

it("has no result when the file does not parse, and says what the parser said", () => {
  const copy = withSource((source) => {
    expect(source).toContain(BOTH);
    return source.replace(
      BOTH,
      "  if (differenceMinor === 0 && return { ok: true, refundedTotal: recorded };",
    );
  });

  const result = run(["--file", copy]);

  expect(result.status).toBe(2);
  expect(result.stderr).toContain("did not parse");
  expect(result.stderr).toContain("Expression expected");
});
