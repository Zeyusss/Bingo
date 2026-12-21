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

const walk = (dir: string, found: string[] = [], includeSpecs = false): string[] => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, found, includeSpecs);
    else if (/\.tsx?$/.test(entry.name) && (includeSpecs || !/\.(spec|test)\.tsx?$/.test(entry.name))) found.push(full);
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

/**
 * The other way an order row is born: straight through the driver, which the create-site scan above
 * cannot see - its own header says so. Two spellings reach the collection in this tree, the fixture
 * helper `insert("orders", …)` and the raw command `{ insert: "orders", documents: … }`, and both
 * write exactly the document they are given. A default in the schema is not a write, so a fixture
 * that leaves `stateVersion` out seeds a row no claim can pin - the same failure the Prisma scan
 * closes on the other path.
 */
const RAW_HELPER = /insert\(\s*"orders"\s*,/g;
const RAW_COMMAND = /insert\s*:\s*"orders"\s*,/g;

/**
 * The document an insert is given. Three shapes reach it: a literal (or an array of them) after the
 * collection name, a property such as `documents:` whose value is that literal, and a name declared
 * above the call. The scan walks past the property name to the first bracket group rather than
 * stopping at the line end, because the raw command puts the collection and the document on
 * separate lines in most of this tree.
 */
const documentOf = (source: string, afterComma: number): string | null => {
  let index = afterComma;
  while (index < source.length && /\s/.test(source[index])) index += 1;
  if (index >= source.length) return null;
  if (OPENERS.includes(source[index])) return argumentOf(source, index);
  const name = /^[A-Za-z_$][\w$]*/.exec(source.slice(index));
  if (!name) return null;
  const after = source[index + name[0].length];
  if (after === "(" || after === ".") {
    // A call or a member chain such as `rows.map((row) => ({ … }))`: the expression is the document.
    let end = index;
    while (end < source.length && source[end] !== ";" && source[end] !== "\n") end += 1;
    return source.slice(index, end);
  }
  if (after === ")" || after === "," || after === ";") return name[0];
  for (let probe = index; probe < Math.min(source.length, index + 4000); probe += 1) {
    if (OPENERS.includes(source[probe])) return argumentOf(source, probe);
    if (source[probe] === ";") return null;
  }
  return null;
};

/** The object literal a name was declared with, when the insert is handed a variable. */
const declaredLiteral = (source: string, name: string): string | null => {
  const declared = new RegExp(`(?:const|let|var)\\s+${name}\\b[^=]*=\\s*`).exec(source);
  if (!declared) return null;
  const start = declared.index + declared[0].length;
  if (!OPENERS.includes(source[start])) return null;
  return argumentOf(source, start);
};

/** Whether the inserted document writes the field, directly or through the name it was declared with. */
const writesVersionIn = (source: string, document: string | null): boolean => {
  if (document === null) return false;
  if (writesVersion(document)) return true;
  const bare = document.trim().replace(/^\[|\]$/g, "").trim();
  const name = /^([A-Za-z_$][\w$]*)$/.exec(bare);
  if (!name) return false;
  const literal = declaredLiteral(source, name[1]);
  return literal !== null && writesVersion(literal);
};

const scanRawInserts = (file: string, rawSource: string): Finding[] => {
  const source = maskComments(rawSource);
  const findings: Finding[] = [];
  for (const pattern of [RAW_HELPER, RAW_COMMAND]) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(source)) !== null) {
      const document = documentOf(source, match.index + match[0].length);
      findings.push({
        file,
        line: source.slice(0, match.index).split("\n").length,
        writes: writesVersionIn(source, document),
      });
    }
  }
  return findings;
};

/**
 * The files allowed to seed a version-less order, each with the reason it is allowed to. Both have
 * the absent and BSON-null shapes as their subject: they write a row with no version on purpose, to
 * prove the heal and the `$ifNull` increment, so a version there would delete the case they exist
 * for. Named rather than filtered, so the limit is stated and the third file that tries it reds.
 */
const MAY_SEED_WITHOUT_VERSION: Record<string, string> = {
  "tests/integration/order-version-write.spec.ts":
    "writes the absent and BSON-null version shapes on purpose: the heal of a version-less row is its subject",
  "tests/integration/order-version-state-first-append.spec.ts":
    "writes the absent and BSON-null version shapes on purpose: the $ifNull increment on such a row is its subject",
};

describe("the raw-insert scanner", () => {
  it("sees a raw insert of an order document, and reds one that leaves the version out", () => {
    const missing = `await insert("orders", { _id: { $oid: id }, shopId: { $oid: shop } });`;
    expect(scanRawInserts("fixture.spec.ts", missing).map((f) => [f.file, f.writes])).toEqual([
      ["fixture.spec.ts", false],
    ]);
    const good = `await insert("orders", { _id: { $oid: id }, stateVersion: 0 });`;
    expect(scanRawInserts("fixture.spec.ts", good).map((f) => f.writes)).toEqual([true]);
  });

  it("follows the document a helper was handed, and reads the array the command was given", () => {
    const throughName = `await insert("orders", document);\nconst document: Record<string, unknown> = { _id: { $oid: id }, stateVersion: 0 };`;
    expect(scanRawInserts("named.spec.ts", throughName).map((f) => f.writes)).toEqual([true]);
    const command = `await raw({ insert: "orders", documents: [doc] });\nconst doc: any = { _id: { $oid: id }, status: "Paid" };`;
    expect(scanRawInserts("command.spec.ts", command).map((f) => f.writes)).toEqual([false]);
    const mapped = `await prisma.$runCommandRaw({ insert: "orders", documents: rows.map((row) => ({ stateVersion: 0, ...row })) });`;
    expect(scanRawInserts("mapped.spec.ts", mapped).map((f) => f.writes)).toEqual([true]);
  });

  it("leaves another collection alone", () => {
    const other = `await insert("sellers", { _id: { $oid: id } });`;
    expect(scanRawInserts("other.spec.ts", other)).toEqual([]);
  });
});

describe("every raw insert of an order writes the position the row starts at", () => {
  const files = [
    ...walk(path.join(ROOT, "tests"), [], true),
    ...walk(path.join(ROOT, "apps")),
    ...walk(path.join(ROOT, "packages")),
  ];
  // This file's own examples are strings, not inserts, so it is not one of the sites it scans.
  const findings = files
    .filter((file) => path.relative(ROOT, file) !== "tests/unit/order-state-version-create-site.spec.ts")
    .flatMap((file) => scanRawInserts(file, fs.readFileSync(file, "utf8")));
  const checked = findings.filter(
    (finding) => !(path.relative(ROOT, finding.file) in MAY_SEED_WITHOUT_VERSION),
  );

  it("finds the raw inserts at all, and finds some it does not exempt", () => {
    // The same failure the create-site scan guards against: a scan that finds nothing approves the
    // whole tree, and an exemption list that covers everything approves it just as quietly.
    expect(findings.length).toBeGreaterThan(0);
    expect(checked.length).toBeGreaterThan(0);
  });

  it("names every file that may seed a version-less order, and each one is still there", () => {
    for (const [file, reason] of Object.entries(MAY_SEED_WITHOUT_VERSION)) {
      expect(reason.length).toBeGreaterThan(40);
      expect(fs.existsSync(path.join(ROOT, file))).toBe(true);
      expect(findings.some((finding) => path.relative(ROOT, finding.file) === file)).toBe(true);
    }
  });

  it.each(checked.map((finding) => [`${path.relative(ROOT, finding.file)}:${finding.line}`, finding] as const))(
    "%s writes stateVersion",
    (_label, finding) => {
      expect(finding.writes).toBe(true);
    },
  );
});
