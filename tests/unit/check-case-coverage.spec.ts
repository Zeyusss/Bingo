// The check's own red, on a tree it did not come with.
//
// `check-case-coverage.js` validates a `needsCase` entry's `helpers` list against what the file
// actually calls. That check used to sit below the `needsCase` branch's `continue`, so on the eight
// rows that owe a case the list was never read - an entry naming a helper its file does not call
// passed as silence.
//
// So the case builds a small tree, names it with `--root`, and asserts the
// verdict: the mismatch reds with a message naming the helper, and the same tree with an honest entry
// is green. It has to red for that reason and no other - a parse error or a missing file would also
// exit 1 and would pass with the validation removed, which is the defect this file exists to close.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const repoRoot = path.join(__dirname, "..", "..");
const script = path.join(repoRoot, "scripts", "check-case-coverage.js");

const makeTree = (entry: Record<string, unknown>, extraProbes = 0) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "case-coverage-"));
  fs.mkdirSync(path.join(root, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(root, "apps", "order-service", "src", "utils"), { recursive: true });
  fs.mkdirSync(path.join(root, "tests", "unit"), { recursive: true });
  // Production files calling exactly one helper each. `extraProbes` exists so two trees can differ
  // in the population the walk counts: two trees of the same shape cannot tell a run that printed
  // one root from a run that walked the other, which is the whole reason the count is asserted
  // beside the name below.
  const entries: Record<string, unknown> = {};
  for (let index = 0; index <= extraProbes; index += 1) {
    const name = index === 0 ? "probe.ts" : `probe-${index + 1}.ts`;
    fs.writeFileSync(
      path.join(root, "apps", "order-service", "src", "utils", name),
      'import { sameNumberAsRead } from "./order-refund-record";\nexport const where = (n: number) => ({ AND: [sameNumberAsRead("refundedMinor", n)] });\n',
    );
    entries[`apps/order-service/src/utils/${name}`] = entry;
  }
  fs.writeFileSync(
    path.join(root, "scripts", "case-coverage-register.json"),
    JSON.stringify({ pinnedNeedsCase: 1 + extraProbes, entries }, null, 2),
  );
  return root;
};

const run = (root: string) => {
  const result = spawnSync(process.execPath, [script, "--strict", "--json", "--root", root], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  return { status: result.status, body: JSON.parse(result.stdout || "{}") };
};

it("reds a needsCase entry that names a helper its file does not call", () => {
  const root = makeTree({ helpers: ["refundableFrom"], specs: [], needsCase: true });
  const { status, body } = run(root);

  expect(status).toBe(1);
  // The reason, not just the exit code: this is the line that would not exist before the fix.
  expect(body.problems).toContain(
    "apps/order-service/src/utils/probe.ts: entry requires refundableFrom, which this file does not call",
  );
  // And it is not red for a reason that would survive the validation being removed.
  expect(body.problems.join("\n")).not.toMatch(/does not exist|calls no guard|no pinnedNeedsCase/);
});

it("names the root it walked, and the name moves with the root it was pointed at", () => {
  // The check takes `--root`, so a run can be pointed at a tree that is not the repository's. Before
  // this line a run said how many files it found and never which tree it found them in, so a green
  // over a fixture and a green over the tree read the same. Two roots, because one root asserted
  // twice is also what a hard-coded line passes.
  // Two trees that differ in the population the walk counts: one production file, and two. The
  // count beside the name is what ties the name to the walk - a run that printed the root it was
  // pointed at and walked another tree would report that tree's population under this one's name,
  // and the counts below would disagree with it.
  const first = makeTree({ helpers: ["sameNumberAsRead"], specs: [], needsCase: true });
  const second = makeTree({ helpers: ["sameNumberAsRead"], specs: [], needsCase: true }, 1);

  const { body } = run(first);
  expect(body.root).toBe(first);
  expect(run(second).body.root).toBe(second);

  const printed = (root: string) =>
    spawnSync(process.execPath, [script, "--strict", "--root", root], { cwd: repoRoot, encoding: "utf8" }).stdout;
  expect(printed(first)).toContain(`walked ${first}`);
  expect(printed(first)).toContain("case coverage: 1 guard-calling file(s), 1 registered");
  expect(printed(second)).toContain(`walked ${second}`);
  expect(printed(second)).toContain("case coverage: 2 guard-calling file(s), 2 registered");
});

it("is green on the same tree when the entry names the helper the file calls", () => {
  const root = makeTree({ helpers: ["sameNumberAsRead"], specs: [], needsCase: true });
  const { status, body } = run(root);

  expect(body.problems).toEqual([]);
  expect(status).toBe(0);
});

it("reds a needsCase entry that omits a helper the file calls", () => {
  const root = makeTree({ helpers: [], specs: [], needsCase: true });
  const { status, body } = run(root);

  expect(status).toBe(1);
  expect(body.problems).toContain("apps/order-service/src/utils/probe.ts: entry names no helpers");
  expect(body.problems).toContain(
    "apps/order-service/src/utils/probe.ts: calls sameNumberAsRead and the entry does not require it",
  );
});
