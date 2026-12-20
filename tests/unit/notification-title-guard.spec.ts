// A guard that has only ever been green on the current tree is a guard nobody has tested. These
// build a tree for each shape and run the script against it, so every way the walk can refuse is
// proven by a case that plants the thing it refuses.
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(__dirname, "../../scripts/check-notification-title.js");

const tree = (files: Record<string, string>): string => {
  const root = mkdtempSync(join(tmpdir(), "notification-title-"));
  for (const [name, body] of Object.entries(files)) {
    const full = join(root, "apps", "demo", "src", name);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, body);
  }
  return root;
};

const run = (root: string): { code: number; out: string } => {
  try {
    const out = execFileSync(process.execPath, [script, "--root", root], { encoding: "utf8" });
    return { code: 0, out };
  } catch (error: any) {
    return { code: error.status ?? -1, out: `${error.stdout ?? ""}${error.stderr ?? ""}` };
  }
};

const writer = (titleExpression: string, prelude = "") => `
${prelude}
export const write = async (prisma: any) => {
  await prisma.notifications.create({
    data: {
      title: ${titleExpression},
      message: "x",
      receiverId: "u",
    },
  });
};
`;

it("refuses a template literal, and names the file it is in", () => {
  const { code, out } = run(tree({ "writer.ts": writer("`${count} orders were not asked`") }));
  expect(code).toBe(1);
  expect(out).toContain("template");
  expect(out).toContain("writer.ts");
});

it("refuses a concatenation", () => {
  const { code, out } = run(tree({ "writer.ts": writer('"Refund " + id') }));
  expect(code).toBe(1);
  expect(out).toContain("concatenation");
});

// The shape a careful author writes when the title is long, and the one an identifier check would
// wave through: the name looks constant and the initialiser is not.
it("refuses an identifier whose own const is not a constant", () => {
  const { code, out } = run(
    tree({ "writer.ts": writer("headline", 'const headline = `Refund ${amount} failed`;') }),
  );
  expect(code).toBe(1);
  expect(out).toContain("identifier-of-template");
});

it("accepts a title bound to a literal in the same file", () => {
  const { out } = run(tree({ "writer.ts": writer("HEADLINE", 'const HEADLINE = "Refund failed";') }));
  expect(out).toContain("ok       apps/demo/src/writer.ts");
  expect(out).toContain("constant-identifier");
  expect(out).toContain("0 finding(s)");
});

it("accepts an imported constant", () => {
  const { out } = run(tree({ "writer.ts": writer("HEADLINE", 'import { HEADLINE } from "./titles";') }));
  expect(out).toContain("imported");
  expect(out).toContain("0 finding(s)");
});

it("accepts a conditional whose two arms are constants", () => {
  const { out } = run(tree({ "writer.ts": writer('won ? "Dispute won" : "Dispute lost"') }));
  expect(out).toContain("conditional-of-constants");
  expect(out).toContain("0 finding(s)");
});

it("does not read a call site written inside a string", () => {
  const { code, out } = run(
    tree({ "writer.ts": 'export const note = "call notifications.create({ data: { title: `${x}` } })";\n' }),
  );
  // No real call site was read, so the walk answers nothing rather than passing.
  expect(code).toBe(2);
  expect(out).toContain("found no notifications.create/upsert call site");
});

it("fails closed when there is no call site at all", () => {
  const { code } = run(tree({ "writer.ts": "export const nothing = 1;\n" }));
  expect(code).toBe(2);
});

// A parameter is the shape the walk cannot follow, and saying so is the point: it is printed and
// counted, and it does not fail, because a note demanded at every helper is a note nobody reads.
it("prints a title passed in as a parameter rather than passing it silently", () => {
  const { out } = run(
    tree({
      "writer.ts": `
export const write = async (prisma: any, title: string) => {
  await prisma.notifications.create({ data: { title, message: "x", receiverId: "u" } });
};
`,
    }),
  );
  expect(out).toContain("unread");
  expect(out).toContain("unresolved-identifier");
  expect(out).toContain("0 finding(s)");
  expect(out).toContain("1 unread");
});

// The real tree is the other half of the fixture: the guard has to be green on the code it lands
// with, and the four decided entries have to match call sites that exist.
it("passes on this repository, with every decided entry matched", () => {
  const { code, out } = run(join(__dirname, "../.."));
  expect(code).toBe(0);
  expect(out).toContain("0 finding(s)");
  expect(out).toContain("0 dead entries");
  // Not a fixed count: the tree gains a notification writer every few days, and a number here
  // would make the guard's own spec red for a change that is the guard working. What has to hold is
  // that the walk read something and that nothing is outstanding.
  expect(out).toMatch(/[1-9]\d* title\(s\) in \d+ file\(s\)/);
});
