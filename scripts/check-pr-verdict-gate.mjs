#!/usr/bin/env node
// Checks the pull-request verdict gate itself: that it refuses the three ways a verdict can
// be absent or wrong, and passes the one way it can be right.
//
// Why this exists: the gate's value is its exit code, and an exit code is the easiest thing
// in a file to disarm without anything else noticing. Change every process.exit(1) to
// process.exit(0) in scripts/pr-verdict-gate.mjs and the messages are all still printed
// while nothing is refused. So the refusals are pinned here, in the same shape as
// check-jest-paths-guard.mjs and check-spec-parse-gate.mjs: fixtures written to a temporary
// directory, the real gate spawned, the exit code asserted.
//
// The cases, and what each proves:
//   no verdict line at all            exit 1  - the gate fails closed on silence
//   a line naming an older commit     exit 1  - a verdict on a tree that moved is stale
//   a line this cannot parse          exit 1  - a verdict we cannot read is not a verdict
//   a line naming a sha from nowhere  exit 1  - it is not in this pull request
//   a line naming the head            exit 0  - and it says which reviewer and which tree
//   a line naming the head's tree      exit 0  - the tree is what a verdict usually quotes
//   a line inside a fenced code block  exit 1  - a quoted example is not a verdict
//   no inputs at all                  exit 1  - a check that cannot read its inputs has not
//                                              checked anything, so it does not pass
//
// Run with: npm run test:pr-verdict
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const gate = join(root, "scripts", "pr-verdict-gate.mjs");
const work = mkdtempSync(join(tmpdir(), "pr-verdict-"));

// A three-commit pull request whose head is the third commit.
const BASE = "1111111111111111111111111111111111111111";
const MIDDLE = "2222222222222222222222222222222222222222";
const HEAD = "3333333333333333333333333333333333333333";
// The head commit's tree object, which is what "git rev-parse <head>^{tree}" answers and
// what a reviewer quoting a tree is naming.
const HEAD_TREE = "5555555555555555555555555555555555555555";

const run = ({ body, head = HEAD, commits = [BASE, MIDDLE, HEAD], headTree = HEAD_TREE }) => {
  const bodyFile = join(work, "body.txt");
  const commitsFile = join(work, "commits.txt");
  writeFileSync(bodyFile, body);
  writeFileSync(commitsFile, commits.join("\n"));
  try {
    const stdout = execFileSync(process.execPath, [gate, "--body-file", bodyFile, "--head", head, "--commits-file", commitsFile, "--head-tree", headTree], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { status: 0, output: stdout };
  } catch (error) {
    return { status: typeof error.status === "number" ? error.status : 1, output: `${error.stdout ?? ""}${error.stderr ?? ""}` };
  }
};

const failures = [];
const check = (name, ok, detail) => {
  if (ok) {
    console.log(`pr verdict gate: ${name}`);
    return;
  }
  console.log(`pr verdict gate: ${name} - FAILED`);
  failures.push(`${name}: ${detail}`);
};

try {
  const none = run({ body: "## What\nA change with no verdict in its body.\n" });
  check("a body with no verdict line is refused", none.status === 1 && /no verdict line/.test(none.output), `exit ${none.status}: ${none.output.trim().slice(0, 300)}`);

  const stale = run({ body: `Reviewed-by: reviewer-a, tree ${MIDDLE}\n` });
  check("a verdict naming an older commit is refused as stale", stale.status === 1 && /stale/.test(stale.output), `exit ${stale.status}: ${stale.output.trim().slice(0, 300)}`);

  const unreadable = run({ body: "Reviewed-by: reviewer-a, looks fine to me\n" });
  check("a line that mentions Reviewed-by but does not parse is refused", unreadable.status === 1 && /none reads/.test(unreadable.output), `exit ${unreadable.status}: ${unreadable.output.trim().slice(0, 300)}`);

  const foreign = run({ body: "Reviewed-by: reviewer-a, tree 4444444444444444444444444444444444444444\n" });
  check("a verdict naming a sha outside the pull request is refused", foreign.status === 1 && /neither the head nor its tree/.test(foreign.output), `exit ${foreign.status}: ${foreign.output.trim().slice(0, 300)}`);

  const good = run({ body: `Some body text.\n\nReviewed-by: reviewer-a, tree ${HEAD}\n` });
  check("a verdict naming the head passes, and says who reviewed which tree", good.status === 0 && good.output.includes(HEAD) && good.output.includes("reviewer-a"), `exit ${good.status}: ${good.output.trim().slice(0, 300)}`);

  const noInputs = (() => {
    try {
      execFileSync(process.execPath, [gate], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      return { status: 0, output: "" };
    } catch (error) {
      return { status: typeof error.status === "number" ? error.status : 1, output: `${error.stdout ?? ""}${error.stderr ?? ""}` };
    }
  })();
  check("run with no inputs at all it refuses rather than passing", noInputs.status === 1 && /inputs missing/.test(noInputs.output), `exit ${noInputs.status}: ${noInputs.output.trim().slice(0, 300)}`);

  const tree = run({ body: `Reviewed-by: reviewer-a, tree ${HEAD_TREE}\n` });
  check(
    "a verdict naming the head's tree passes, and says it matched the tree",
    tree.status === 0 && tree.output.includes("reviewed tree") && tree.output.includes(HEAD_TREE),
    `exit ${tree.status}: ${tree.output.trim().slice(0, 300)}`
  );

  const commit = run({ body: `Reviewed-by: reviewer-a, head ${HEAD}\n` });
  check(
    "a verdict naming the head commit passes, and says it matched the commit",
    commit.status === 0 && commit.output.includes("reviewed head commit"),
    `exit ${commit.status}: ${commit.output.trim().slice(0, 300)}`
  );

  const fenced = run({ body: "For example:\n```\nReviewed-by: reviewer-a, tree " + HEAD_TREE + "\n```\n" });
  check(
    "a verdict inside a fenced code block is not a verdict",
    fenced.status === 1 && /no verdict line/.test(fenced.output),
    `exit ${fenced.status}: ${fenced.output.trim().slice(0, 300)}`
  );

  const fencedBesideReal = run({
    body: "```\nReviewed-by: reviewer-a, tree " + MIDDLE + "\n```\nReviewed-by: reviewer-b, head " + HEAD + "\n",
  });
  check(
    "a real verdict beside a quoted one passes on the real one",
    fencedBesideReal.status === 0 && fencedBesideReal.output.includes("reviewer-b"),
    `exit ${fencedBesideReal.status}: ${fencedBesideReal.output.trim().slice(0, 300)}`
  );

  const moved = run({ body: `Reviewed-by: reviewer-a, tree ${HEAD}\n`, head: MIDDLE });
  check("the same verdict is refused once the head has moved back", moved.status === 1, `exit ${moved.status}: ${moved.output.trim().slice(0, 300)}`);
} finally {
  rmSync(work, { recursive: true, force: true });
}

if (failures.length) {
  console.error(`\n${failures.length} check(s) failed:`);
  for (const failure of failures) console.error(`  ${failure}`);
  process.exit(1);
}
