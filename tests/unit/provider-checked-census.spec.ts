// The provider read is the only thing between a re-send and a second refund, and it is turned off by
// one option. This case is the census over that option, because the option itself cannot report its
// own misuse: `providerChecked: true` on a path that did not just ask reads as "already checked" and
// processRefund then skips the `refunds.list` that is the whole protection.
//
// Three facts are held here, and each one has been wrong in this tree at least once:
//
// 1. Only the sweep passes it. Every path that can send goes through processRefund, and
//    processRefund performs the read itself unless this option says otherwise; a second caller
//    passing it is a route that sends without asking the provider.
// 2. The caller that passes it asks first, in the same function, before the send. The option is a
//    statement about what that function has already done, so the ask has to be in the function the
//    option is written in - not in a caller of it, and not after the send.
// 3. The gate reads the option by the same name it is written with. This one is the reason the
//    census exists at all: an option set in the options object but read off the order was read as
//    `undefined`, the read ran twice, and nothing in the tree went red - the flag was simply never
//    reached. A rename on either side has to fail here rather than silently disable the read.
import fs from "fs";
import path from "path";

const REPO_ROOT = path.resolve(__dirname, "../..");
const SWEEP = "apps/order-service/src/utils/settle-pending-refund.ts";
const PROCESS_REFUND = "apps/order-service/src/utils/processRefund.ts";

// Source only: specs pass the option deliberately (they are proving what happens when it is set),
// and fixtures are not the tree. Both would make the census about the tests rather than the service.
const SCAN_ROOTS = ["apps", "packages"];
const NOT_SOURCE = /(\.spec\.|\.test\.|__tests__|\/fixtures\/|\/node_modules\/)/;

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (NOT_SOURCE.test(`${full}/`)) continue;
      sourceFiles(full, out);
    } else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) {
      if (!NOT_SOURCE.test(full)) out.push(full);
    }
  }
  return out;
}

function rel(full: string) {
  return path.relative(REPO_ROOT, full).split(path.sep).join("/");
}

function read(relative: string) {
  return fs.readFileSync(path.join(REPO_ROOT, relative), "utf8");
}

// 1-based line numbers of every line in `text` matching `pattern`.
function linesMatching(text: string, pattern: RegExp): number[] {
  const hits: number[] = [];
  text.split("\n").forEach((line, index) => {
    if (pattern.test(line)) hits.push(index + 1);
  });
  return hits;
}

// The top-level declaration a line sits inside, by indentation: this file's functions are
// `export const name = async (` at column 0, so the nearest preceding line starting with `export`
// or `const` at column 0 that opens a block names the enclosing function.
function enclosingTopLevel(text: string, lineNumber: number): string {
  const lines = text.split("\n");
  for (let i = lineNumber - 2; i >= 0; i -= 1) {
    if (/^(export\s+)?(const|async function|function)\s+[A-Za-z_$][\w$]*/.test(lines[i])) {
      return lines[i].trim();
    }
  }
  return "";
}

// The text of the block opened by the `{` that ends line `lineNumber`, by brace counting from that
// `{`. Used for the gate: the question is what the `if (!options.providerChecked)` actually guards.
function blockAfter(text: string, lineNumber: number): string {
  const lines = text.split("\n");
  const start = lines[lineNumber - 1];
  const open = start.lastIndexOf("{");
  if (open === -1) return "";
  let depth = 0;
  let collected = "";
  for (let i = lineNumber - 1; i < lines.length; i += 1) {
    const line = i === lineNumber - 1 ? lines[i].slice(open) : lines[i];
    for (const ch of line) {
      if (ch === "{") depth += 1;
      if (ch === "}") depth -= 1;
    }
    collected += `${line}\n`;
    if (depth === 0) break;
  }
  return collected;
}

describe("the providerChecked census", () => {
  const passers = sourceFiles(path.join(REPO_ROOT, SCAN_ROOTS[0]))
    .concat(sourceFiles(path.join(REPO_ROOT, SCAN_ROOTS[1])))
    .filter((file) => /providerChecked\s*:\s*true/.test(fs.readFileSync(file, "utf8")))
    .map(rel);

  it("finds the option at all, so a rename cannot leave this case scanning nothing", () => {
    // Both halves are asserted: if the sweep stops passing the option, the case below would pass
    // vacuously over an empty list, and a gate that reads a name nobody writes is the same defect
    // in the other direction.
    expect(fs.existsSync(path.join(REPO_ROOT, SWEEP))).toBe(true);
    expect(fs.existsSync(path.join(REPO_ROOT, PROCESS_REFUND))).toBe(true);
    expect(passers.length).toBeGreaterThan(0);
  });

  it("is passed from the sweep and from nowhere else in the service", () => {
    expect(passers).toEqual([SWEEP]);
  });

  it("is passed once in the sweep, in the function that asked the provider first", () => {
    const text = read(SWEEP);
    const passes = linesMatching(text, /providerChecked\s*:\s*true/);
    expect(passes).toHaveLength(1);
    const pass = passes[0];

    expect(enclosingTopLevel(text, pass)).toContain("settlePendingRefund");

    const asks = linesMatching(text, /deps\.refundAlreadyIssued\s*\(/);
    expect(asks.length).toBeGreaterThan(0);
    const ask = asks[0];
    // The ask is in this function, above the pass: the option is a statement about work this
    // function has already done, and a pass without a preceding ask in the same body is the
    // defect the option exists to prevent.
    expect(ask).toBeLessThan(pass);
    expect(enclosingTopLevel(text, ask)).toContain("settlePendingRefund");

    // And nothing is sent before the answer is read: the answer's own gate sits between the ask
    // and the pass, so an answer other than "not-issued" returns before the send.
    const gates = linesMatching(text, /answer\s*!==\s*['"]not-issued['"]/);
    expect(gates.length).toBeGreaterThan(0);
    expect(gates[0]).toBeGreaterThan(ask);
    expect(gates[0]).toBeLessThan(pass);

    // Every send in the function comes after the ask, not only the one carrying the option.
    const sends = linesMatching(text, /deps\.processRefund\s*\(/);
    expect(sends.length).toBeGreaterThan(0);
    for (const send of sends) expect(send).toBeGreaterThan(ask);
  });

  it("is read by the gate under the name it is written with", () => {
    const text = read(PROCESS_REFUND);
    const gates = linesMatching(text, /if\s*\(\s*!options\.providerChecked\s*\)/);
    expect(gates).toHaveLength(1);
    // The read lives inside the gate: an option that turns the read off has to be the same option
    // that turns it back on, and the read is what a caller is claiming to have done.
    const guarded = blockAfter(text, gates[0]);
    expect(guarded).toContain("refundAlreadyIssued");
    // The option is optional, so the gate is the only thing standing between a caller that leaves
    // it out and a send with no read at all.
    expect(text).toContain("providerChecked?: boolean");
  });
});
