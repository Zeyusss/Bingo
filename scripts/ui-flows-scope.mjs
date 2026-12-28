// Whether the browser checks have anything to look at in this pull request.
//
// Every UI landing pays ui-flows, eleven to thirteen minutes of it, and the job
// builds ten services and starts three UIs before it looks at a page. A change
// that touches only a jest spec or a markdown file cannot change what the
// browser loads - a spec is not in the bundle and neither is a doc - so paying
// that cost for it is paying it for nothing. This decides that class, and it is
// the only thing that decides it: the workflow itself no longer filters on paths,
// because a filtered-out workflow creates no run at all and an absent check reads
// as a passing one. The decision has to be a job that always runs and says so.
//
// What it deliberately does not decide, and why the answer to "skip a component
// and its spec" is no: tests/ui selects by DOM (click-flows.mjs alone is 69
// selector reads), so a component, a class name or a markup change is exactly the
// class those checks exist to catch. Whether a component is rendered on a page
// they visit is a fact about the component graph, not about the path, and no
// path predicate can tell "cosmetic" from "renamed the button the check clicks".
// The same goes for a service change: the checks run against the real services,
// and a response shape that moves breaks the flow.
//
// So the rule is a whole-PR test, not a per-file one: skip only when every
// changed file is a jest test file under apps/ or packages/. One production file,
// one workflow, one config, one spec under tests/ui or tests/e2e, or a list it
// cannot read - and the job runs.
//
// It fails closed in every direction, and one of those directions is a rename:
// `git diff --name-only` reports a pure rename as its NEW path alone, so a
// production page renamed to `page.spec.tsx` reads as a jest spec and the whole
// PR decides skip. The diff is therefore read with `--no-renames`, which lists
// the old path as a deletion and the new one as an addition - and the old path is
// not a spec, so the checks run.
//
// Usage (the ui-e2e.yml ui-scope job):
//   node scripts/ui-flows-scope.mjs --base origin/master --event pull_request [--github-output <file>]
// Exit: 0 always, for a decision and for an unreadable diff alike. The decision is not
// carried by the exit code - it is carried by the line this prints and by `needed=` in
// the file named by --github-output, and the unreadable-diff path writes `needed=true`
// there rather than only saying so in prose. A caller that gates on the output therefore
// runs the checks when the diff could not be read, which is the direction this file
// wants: an unread diff is not evidence of a spec-only change.
import { execFileSync } from "node:child_process";
import fs from "node:fs";

const TEST_FILE = /(^|\/)(__tests__\/|[^/]+\.(spec|test)\.(ts|tsx|js|jsx|mjs|cjs)$)/;
const SCOPE = /^(apps|packages)\//;
// A jest spec under tests/unit is a jest test the browser never loads, the same
// argument as an app spec. A spec under tests/ui or tests/e2e is not in that
// class: those are the checks themselves, and changing one has to run them.
const UNIT_SPEC = /^tests\/unit\//;
// Markdown is never imported into a bundle - next.config.js handles .mdx, not
// .md - so a docs edit cannot change what a browser loads. .mdx is deliberately
// outside this class, because an mdx file IS a page.
const DOC = /^(docs\/.+\.md|[^/]+\.md)$/;

/**
 * A file whose change cannot change what the browser loads: a jest spec the
 * bundle never contains, or documentation. Everything else runs the checks.
 * @param {string} file
 */
const cannotReachTheBrowser = (file) =>
  DOC.test(file) || (TEST_FILE.test(file) && (SCOPE.test(file) || UNIT_SPEC.test(file)));

/**
 * The decision, as a pure function of the changed paths and the event, so it has
 * cases that do not need a git repository.
 * @param {{ files: string[], event: string }} input
 */
/**
 * Whether the event alone decides, without a file list.
 *
 * A push to master is the record that this sha's browser checks passed, and it costs one run per
 * merge rather than one per edit, so anything that is not a pull request runs the suite in full.
 *
 * Exported because both entry points have to ask it before they read anything. A caller that reads
 * its file list first and applies the rule afterwards cannot reach it: the read either succeeds, and
 * the rule is skipped, or it fails, and the caller reports a read failure for an event that never
 * had anything to read.
 */
export const eventDecidesWithoutFiles = (event) => event !== "pull_request";

export const scope = ({ files, event }) => {
  if (eventDecidesWithoutFiles(event)) return { needed: true, reason: "not a pull request: the master record runs in full" };
  // Read and empty is not unreadable. The sentence says which: a list that was read and lists no
  // files is a fact about the change, and a reader told "could not be read" for it is told the call
  // failed when it answered.
  if (files.length === 0) return { needed: true, reason: "the changed-file list was read and lists no files" };
  const outside = files.filter((file) => !cannotReachTheBrowser(file));
  if (outside.length > 0)
    return {
      needed: true,
      reason: `${outside[0]} is not a jest test under apps/, packages/ or tests/unit, and is not documentation`,
      outside,
    };
  return {
    needed: false,
    reason: `every changed file is a jest test under apps/, packages/ or tests/unit, or documentation (${files.length})`,
    outside: [],
  };
};

const invokedDirectly = () => process.argv[1] && process.argv[1].endsWith("ui-flows-scope.mjs");

if (invokedDirectly()) {
  const args = process.argv.slice(2);
  const argOf = (flag, fallback) => {
    const at = args.indexOf(flag);
    return at >= 0 && args[at + 1] ? args[at + 1] : fallback;
  };
  const base = argOf("--base", "origin/master");
  // A file of paths, so the decision has cases that do not need a repository.
  const filesFile = argOf("--files", null);
  const event = argOf("--event", process.env.GITHUB_EVENT_NAME ?? "pull_request");
  const outputFile = argOf("--github-output", null);
  let files = [];
  try {
    files = filesFile
      ? fs.readFileSync(filesFile, "utf8").split("\n").map((line) => line.trim()).filter(Boolean)
      : execFileSync("git", ["diff", "--name-only", "--no-renames", `${base}...HEAD`], { encoding: "utf8" })
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean);
  } catch (error) {
    // A base that cannot be resolved is not an empty diff. Say so, and run - and say it in the
    // output the workflow reads, not only in prose. An empty output is not `false`, so today the
    // job runs the suite anyway, but it runs because the gate tests `!= 'false'` rather than
    // because this file told it anything: flip that test to `== 'true'` and this path would skip
    // the browser checks, which is the opposite of what this file exists to decide.
    const reason = `the diff against ${base} could not be read (${String(error?.message ?? error).split("\n")[0]})`;
    console.log(`ui-flows scope: ${reason}, so the checks run.`);
    if (outputFile) fs.appendFileSync(outputFile, "needed=true\n");
    process.exit(0);
  }
  const decision = scope({ files, event });
  console.log(`ui-flows scope: ${decision.needed ? "run" : "skip"} - ${decision.reason}`);
  if (outputFile) fs.appendFileSync(outputFile, `needed=${decision.needed}\n`);
}
