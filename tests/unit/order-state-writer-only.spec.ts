// One writer for the order's state, and this is what keeps it one.
//
// `orders.status` and `orders.deliveryStatus` are the projection of the order's
// event log, and the projection is written in exactly one place
// (apps/order-service/src/utils/order-events.ts, `recordOrderEvent`). That is the
// property the whole chain rests on: a screen can trust the column only because
// the log and the column move together, and one write that sets the column without
// an event breaks it silently - the replay check would find the row days later,
// and in between the money paths that read `status: "Paid"` and
// `deliveryStatus: "Delivered"` act on a state nothing justifies.
//
// So this is a source-level check, not a runtime one: it reads the repo and fails
// when a write to the orders model carries `status` or `deliveryStatus` in its
// data block anywhere but the writer. It is deliberately dumb about meaning and
// precise about shape - the data block is extracted by matching braces, comments
// are stripped first (a comment that mentions a field is not a write, and a
// commented-out write is not one either), and the field name is matched with a
// boundary so `refundStatus`, `paymentStatus` and `deliveryStatusNote` are not
// mistaken for it.
//
// An exception is a line in ALLOW with the reason a reviewer needs to tell it from
// an oversight, keyed on the file and the field: the creation path, which writes
// the first status and appends `order_placed` in the same transaction, is the one
// that exists today. An entry that matches nothing fails the run, the way the
// guarded-write allow-list does, so an exception cannot outlive the write it was
// written for.
import fs from "fs";
import path from "path";

const ROOT = path.join(__dirname, "../..");
const WRITER = "apps/order-service/src/utils/order-events.ts";
const ROOTS = ["apps", "packages"];

type Finding = { file: string; line: number; field: string; snippet: string };

type AllowEntry = { file: string; field: string; reason: string };

// This list is closed, not open. The writer is the only place an existing order's
// state moves, and an entry here is a claim that a write is not that: it has to
// come to review with its reason before it goes in, and the default answer is that
// the write goes through the writer. A list that grows by one plausible entry at a
// time is how the guarded-write allow-list reached 48 entries.
const ALLOW: AllowEntry[] = [
  {
    file: "apps/order-service/src/controllers/order/payment.ts",
    field: "status",
    reason:
      "The creation path, and the only write in the repo with this excuse: the row does not exist yet, so there is no stateVersion to guard and nothing for the log to disagree with. An order is born with its first status in the same transaction that appends its `order_placed` (or `cod_placed`) event (`recordOrderEventOnly`), so the column and the log are created together. This entry stops being necessary the moment creation stops being a single write: if an order is ever created without its placing event in that transaction, the replay check compares nothing for it and this exception becomes a hole. It also stops being necessary if the chain grows a creation event that carries the first status, at which point the create writes only what the event already says and this check can require the writer for it too.",
  },
  {
    file: "apps/order-service/src/controllers/order/payment.ts",
    field: "deliveryStatus",
    reason:
      "The same creation path, the other half of the pair: the first delivery step is written with the first status, and the `order_placed` event appended beside it folds to exactly this value, which is why the replay check compares an order from its creation rather than from its first change. Same condition as the entry above: it is unnecessary once the create stops being the one write that establishes both the column and the event, and it must be deleted with it rather than left behind.",
  },
];

// Comment stripping has to keep the code's structure: a line comment ends at the
// newline, a block comment becomes as many newlines as it spanned, so line numbers
// in a finding still point at the line a reader will find the write on.
const stripComments = (source: string): string =>
  source
    .replace(/\/\*[\s\S]*?\*\//g, (match) => "\n".repeat(match.split("\n").length - 1))
    .replace(/(^|[^:\\])\/\/[^\n]*/g, "$1");

const walk = (dir: string, out: string[] = []): string[] => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.tsx?$/.test(entry.name) && !entry.name.endsWith(".d.ts")) out.push(full);
  }
  return out;
};

const closeBrace = (source: string, open: number): number => {
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    const char = source[index];
    if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return -1;
};

// The end of the call that starts at `open`, so a write's data block is read from its own
// argument list and never from the statement after it. The fixed distance this replaces read the
// next write's fields as this one's - a cut that adds a refund-only write beside the claim's
// release write was reported as setting state it never sets.
// Quoted spans are skipped, because a `)` inside a note or a search term is not the end of a
// call. Without this the bound closes early on any argument carrying a bracket in a string, the
// `data:` block falls outside the span, and a write that sets state becomes invisible - a false
// negative, which is worse than the misattribution this replaced.
const closeParen = (source: string, open: number): number => {
  let depth = 0;
  let quote: string | null = null;
  for (let index = open; index < source.length; index += 1) {
    const char = source[index];
    if (quote) {
      if (char === "\\") index += 1;
      else if (char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === '"' || char === "`") {
      quote = char;
      continue;
    }
    if (char === "(") depth += 1;
    else if (char === ")") {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return source.length;
};

// The data block of a write, wherever it sits in the argument list. A write whose
// data is a variable (`data: patch`) is not a state write this reader can see, and
// saying so here is better than guessing: the guarded-write scanner reads the same
// shape and has the same limit.
const dataBlocks = (source: string, callStart: number): string[] => {
  const blocks: string[] = [];
  let index = callStart;
  const open = source.indexOf("(", callStart);
  const limit = open < 0 ? Math.min(source.length, callStart + 4000) : closeParen(source, open);
  while (index < limit) {
    const next = source.indexOf("data:", index);
    // `indexOf` searches the whole file, so a search that starts inside the call can return a
    // `data:` from the statement after it. The bound has to apply to the RESULT, not only to where
    // the search starts - that was the second way this reader reached the next write.
    if (next < 0 || next > limit) break;
    const brace = source.indexOf("{", next);
    if (brace < 0) break;
    // `data: patch` - no object literal here.
    if (source.slice(next + 5, brace).trim().length > 0) {
      index = next + 5;
      continue;
    }
    const end = closeBrace(source, brace);
    if (end < 0) break;
    blocks.push(source.slice(brace, end + 1));
    index = end + 1;
    if (source.slice(index, index + 300).includes(")") && !source.slice(index, index + 300).includes("update")) break;
  }
  return blocks;
};

const scan = (rootDir = ROOT): { findings: Finding[]; allowHits: Map<AllowEntry, number> } => {
  const findings: Finding[] = [];
  const allowHits = new Map<AllowEntry, number>();
  const files = ROOTS.flatMap((dir) => {
    const full = path.join(rootDir, dir);
    return fs.existsSync(full) ? walk(full) : [];
  });

  for (const file of files) {
    const relative = path.relative(rootDir, file).split(path.sep).join("/");
    if (relative === WRITER) continue;
    const source = stripComments(fs.readFileSync(file, "utf8"));
    // Every write to the orders model: plural, singular, and the raw create path.
    const write = /\.orders\.(updateMany|update|create|createMany|upsert)\s*\(/g;
    let match: RegExpExecArray | null;
    while ((match = write.exec(source))) {
      for (const block of dataBlocks(source, match.index)) {
        for (const field of ["status", "deliveryStatus"]) {
          const fieldMatch = new RegExp(`(?<![\\w.$])${field}\\s*:`).exec(block);
          if (!fieldMatch) continue;
          const line = source.slice(0, match.index).split("\n").length;
          const finding: Finding = {
            file: relative,
            line,
            field,
            snippet: block.replace(/\s+/g, " ").slice(0, 160),
          };
          const allowed = ALLOW.find((entry) => entry.file === relative && entry.field === field);
          if (allowed) allowHits.set(allowed, (allowHits.get(allowed) ?? 0) + 1);
          else findings.push(finding);
        }
      }
    }
  }

  return { findings, allowHits };
};

describe("the order's state has one writer", () => {
  it("no write to the orders model sets status or deliveryStatus outside the event writer", () => {
    const { findings } = scan();
    const listed = findings.map(
      (finding) => `${finding.file}:${finding.line} sets ${finding.field} - ${finding.snippet}`,
    );
    expect(listed).toEqual([]);
  });

  it("no allow-list entry outlives the write it was written for", () => {
    const { allowHits } = scan();
    const dead = ALLOW.filter((entry) => !allowHits.has(entry)).map((entry) => `${entry.file} (${entry.field})`);
    expect(dead).toEqual([]);
  });

  it("reads the shape it claims to read", () => {
    // The reader's own fixtures, because a scan that quietly matches nothing passes
    // this suite and protects nothing. A temporary tree is scanned the way the repo
    // is: one write the rule must catch, one it must not.
    const dir = fs.mkdtempSync(path.join(require("os").tmpdir(), "order-writer-only-"));
    fs.mkdirSync(path.join(dir, "apps/order-service/src/controllers"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "apps/order-service/src/controllers/sneaky.ts"),
      [
        "const go = async (prisma: any) => {",
        "  // a comment that mentions status: is not a write",
        "  await prisma.orders.updateMany({",
        "    where: { id: 'o1' },",
        "    data: { status: 'Paid', updatedAt: new Date() },",
        "  });",
        "};",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(dir, "apps/order-service/src/controllers/fine.ts"),
      [
        "const go = async (prisma: any) => {",
        "  await prisma.orders.updateMany({ where: { id: 'o1' }, data: { refundStatus: 'refunded' } });",
        "  await prisma.orders.updateMany({ where: { id: 'o1' }, data: { paidIntentSeenAt: new Date() } });",
        "};",
      ].join("\n"),
    );

    const { findings } = scan(dir);
    expect(findings).toHaveLength(1);
    expect(findings[0].file).toBe("apps/order-service/src/controllers/sneaky.ts");
    expect(findings[0].field).toBe("status");
  });

  it("ends a write's span at its own call, not at the next one", () => {
    // Two writes in one function, the second setting a field the first does not. The reader used
    // to scan forward for `data:` past the end of the call, so it reported the FIRST write's line
    // with the SECOND write's fields - which is how a cut that adds a refund-only write beside the
    // claim's release write was reported as setting status and deliveryStatus it never sets.
    const dir = fs.mkdtempSync(path.join(require("os").tmpdir(), "order-writer-span-"));
    fs.mkdirSync(path.join(dir, "apps/order-service/src/controllers"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "apps/order-service/src/controllers/pair.ts"),
      [
        "const go = async (prisma: any) => {",
        "  await prisma.orders.updateMany({",
        "    where: { id: 'o1' },",
        "    data: { refundStatus: 'manual' },",
        "  });",
        "  await prisma.orders.updateMany({",
        "    where: { id: 'o1' },",
        "    data: { status: 'Cancelled', deliveryStatus: 'Cancelled' },",
        "  });",
        "};",
      ].join("\n"),
    );

    const { findings } = scan(dir);
    // Only the second write sets state, and it is reported once per field, at its own line.
    expect(findings).toHaveLength(2);
    expect(findings.every((finding) => finding.field !== "refundStatus")).toBe(true);
    expect(new Set(findings.map((finding) => finding.line))).toEqual(new Set([6]));
  });

  it("does not end a call at a bracket inside a string", () => {
    // The other side of the same bound: a `)` in a note or a search term is not the end of the
    // call. Reading it as one hides every write in the call - a false negative, which is worse
    // than the misattribution the span fix replaced.
    const dir = fs.mkdtempSync(path.join(require("os").tmpdir(), "order-writer-quote-"));
    fs.mkdirSync(path.join(dir, "apps/order-service/src/controllers"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "apps/order-service/src/controllers/quoted.ts"),
      [
        "const go = async (prisma: any) => {",
        "  await prisma.orders.updateMany({",
        "    where: { note: 'closed ) here' },",
        "    data: { status: 'Cancelled' },",
        "  });",
        "  await prisma.orders.updateMany({",
        "    where: { note: 'refund (manual) case' },",
        "    data: { deliveryStatus: 'Cancelled' },",
        "  });",
        "};",
      ].join("\n"),
    );

    const { findings } = scan(dir);
    // Both writes are seen, each with its own field and its own line.
    expect(findings).toHaveLength(2);
    expect(findings.map((finding) => finding.field).sort()).toEqual(["deliveryStatus", "status"]);
    expect(new Set(findings.map((finding) => finding.line))).toEqual(new Set([2, 6]));
  });
});
