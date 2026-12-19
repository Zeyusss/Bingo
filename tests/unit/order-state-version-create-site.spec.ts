// Every order the code creates writes the position it starts at.
//
// `orders.stateVersion` is a required `Int @default(0)` in the schema, and a default is not a
// write: a row written before the column existed holds no value at all, and Prisma will not build
// a filter naming null for a required column, so a claim that pins such a row matches nothing and
// the write vanishes with no error. That is the state two rows have been chasing all week, and the
// writer's heal repairs a row that is already version-less - it cannot stop one being born that
// way.
//
// So this scans the create sites the way `order-session-id-create-site.spec.ts` scans them for the
// session id and `order-number-create-site.spec.ts` for the order number: the schema cannot make
// the field required on a collection that already holds rows, so the create site is what closes
// the gap. It reads code, not comments - a comment can name a field the call does not write - and
// it fails on its own blindness: a scan that finds no create site is a failure here, not a pass,
// and the scanner is exercised against one good and two bad fixtures, so a change that breaks the
// scanner reds this file rather than approving every create site in the tree.
//
// What this does not prove, said here rather than left to a reader to discover. It counts brackets
// over the source as written, string contents included, so a `{` or `(` inside a string literal
// unbalances the argument, `argumentOf` returns null, and that site reads as a failure - a false
// RED, never a false green, and the fixtures below pin which direction the scanner errs in. And it
// reads TypeScript only: a raw driver insert on the orders collection is invisible to it, so this
// closes the create sites the code writes and not the ones a script could.
import fs from "node:fs";
import path from "node:path";

const ROOT = path.join(__dirname, "..", "..");

/** The calls that write an order row. `upsert` can create one. */
const CREATE_CALL = /\.orders\.(create|createMany|upsert)\s*\(/g;
const OPENERS = "({[";
const CLOSERS = ")}]";

/** Comments blanked to spaces so a position in the result is the same position in the source. */
const maskComments = (source: string): string => {
  const out = source.split("");
  let index = 0;
  while (index < source.length) {
    const char = source[index];
    const next = source[index + 1];
    if (char === "/" && next === "/") {
      while (index < source.length && source[index] !== "\n") {
        out[index] = " ";
        index += 1;
      }
    } else if (char === "/" && next === "*") {
      out[index] = " ";
      out[index + 1] = " ";
      index += 2;
      while (index < source.length && !(source[index] === "*" && source[index + 1] === "/")) {
        if (source[index] !== "\n") out[index] = " ";
        index += 1;
      }
      if (index < source.length) {
        out[index] = " ";
        out[index + 1] = " ";
        index += 2;
      }
    } else {
      index += 1;
    }
  }
  return out.join("");
};

/** The call's own argument text, found by matching brackets from the parenthesis that opens it. */
const argumentOf = (source: string, openParen: number): string | null => {
  let depth = 0;
  for (let index = openParen; index < source.length; index += 1) {
    const char = source[index];
    if (OPENERS.includes(char)) depth += 1;
    else if (CLOSERS.includes(char)) {
      depth -= 1;
      if (depth === 0) return source.slice(openParen, index + 1);
    }
  }
  return null;
};

/**
 * What a create site writes for the position: `0`, a number, or a name bound elsewhere. `undefined`
 * is the one value that names the field and writes nothing, which is the failure this exists for.
 */
const writesVersion = (argument: string): boolean => {
  const match = /(?:^|[{,\s])stateVersion\s*:\s*([^,}\n]+)/.exec(argument);
  if (!match) return false;
  const value = match[1].trim();
  if (value === "undefined") return false;
  return /^(0|[1-9][0-9]*)$/.test(value) || /^[A-Za-z_$][\w$.]*$/.test(value);
};

type Finding = { file: string; line: number; writes: boolean };

const scan = (file: string, rawSource: string): Finding[] => {
  const source = maskComments(rawSource);
  const findings: Finding[] = [];
  CREATE_CALL.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CREATE_CALL.exec(source)) !== null) {
    const openParen = source.indexOf("(", match.index);
    const argument = argumentOf(source, openParen);
    const line = source.slice(0, match.index).split("\n").length;
    findings.push({ file, line, writes: argument ? writesVersion(argument) : false });
  }
  return findings;
};

const walk = (dir: string, found: string[] = []): string[] => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, found);
    else if (/\.tsx?$/.test(entry.name) && !/\.(spec|test)\.tsx?$/.test(entry.name)) found.push(full);
  }
  return found;
};

describe("the scanner", () => {
  it("reads the field out of a create site, and follows a name to a value", () => {
    const good = `const row = await tx.orders.create({ data: { status: "pending_payment", stateVersion: 0 } });`;
    expect(scan("good.ts", good).map((f) => f.writes)).toEqual([true]);
    const bound = `await tx.orders.create({ data: { stateVersion: startingVersion } });`;
    expect(scan("bound.ts", bound).map((f) => f.writes)).toEqual([true]);
  });

  it("reds a create site that leaves the field out, and one that writes undefined", () => {
    const missing = `await tx.orders.create({ data: { status: "pending_payment" } });`;
    expect(scan("missing.ts", missing).map((f) => f.writes)).toEqual([false]);
    const undefinedValue = `await tx.orders.create({ data: { stateVersion: undefined } });`;
    expect(scan("undefined.ts", undefinedValue).map((f) => f.writes)).toEqual([false]);
  });

  it("does not read a field name out of a comment", () => {
    const commented = `await tx.orders.create({ data: {\n  // stateVersion: 0,\n  status: "pending_payment"\n} });`;
    expect(scan("commented.ts", commented).map((f) => f.writes)).toEqual([false]);
  });
});

describe("every order create site writes the position the row starts at", () => {
  const files = [...walk(path.join(ROOT, "apps")), ...walk(path.join(ROOT, "packages"))];
  const findings = files.flatMap((file) => scan(file, fs.readFileSync(file, "utf8")));

  it("finds the create sites at all", () => {
    // A scan that finds nothing approves every site in the tree, which is the failure this file
    // exists to catch wearing a green tick.
    expect(findings.length).toBeGreaterThan(0);
  });

  it.each(findings.map((finding) => [`${path.relative(ROOT, finding.file)}:${finding.line}`, finding] as const))(
    "%s writes stateVersion",
    (_label, finding) => {
      expect(finding.writes).toBe(true);
    },
  );
});
