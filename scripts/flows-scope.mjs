// Whether the end-to-end flows have anything to look at in this pull request.
//
// The mirror of scripts/ui-flows-scope.mjs for the other suite that costs a landing ten minutes of
// stack startup: e2e.yml starts the real services against a throwaway MongoDB, Redis and mail
// catcher before it runs tests/e2e/flows.mjs. It used to decide that with a `paths:` filter on the
// pull_request trigger, and a filter buys its saving by creating no run at all - so a pull that
// touched a service and a markdown file got a workflow that never started, and a check that is
// absent reads as a check that passed. The filter is gone from the workflow. This is the decision
// instead, made in a job that always runs and says what it decided.
//
// The class is imported rather than copied, because the rule is the same rule and the argument for
// it is the same argument: a jest spec the bundle never contains, and a markdown file, cannot
// change what a service serves, so a pull made only of those two cannot change a flow. Everything
// else runs the suite - one service file, one package file, the prisma schema or a migration, one
// workflow, a spec under tests/e2e or tests/integration, a config, a dependency, an empty diff, an
// unreadable diff. Two copies of a rule this shape drift, and the drift would be silent in the
// direction that skips, so there is one copy and this file is a second entry point to it.
//
// Usage (the e2e.yml e2e-scope job):
//   node scripts/flows-scope.mjs --base origin/master --event pull_request [--github-output <file>]
// Exit: 0 always, for a decision and for an unreadable diff alike. The decision is carried by the
// line this prints and by `needed=` in the file named by --github-output, and the unreadable-diff
// path writes `needed=true` there - so a caller that gates on `!= 'false'` runs the suite when the
// diff could not be read, which is the direction this file wants.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { scope } from "./ui-flows-scope.mjs";

const invokedDirectly = () => process.argv[1] && process.argv[1].endsWith("flows-scope.mjs");

if (invokedDirectly()) {
  const args = process.argv.slice(2);
  const argOf = (flag, fallback) => {
    const at = args.indexOf(flag);
    return at >= 0 && args[at + 1] ? args[at + 1] : fallback;
  };
  const base = argOf("--base", "origin/master");
  // A file of paths, so the decision has cases that do not need a git repository.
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
    // output the workflow reads, not only in prose, so the decision does not depend on which way
    // the job's `if:` is written.
    const reason = `the diff against ${base} could not be read (${String(error?.message ?? error).split("\n")[0]})`;
    console.log(`e2e-flows scope: ${reason}, so the flows run.`);
    if (outputFile) fs.appendFileSync(outputFile, "needed=true\n");
    process.exit(0);
  }
  const decision = scope({ files, event });
  console.log(`e2e-flows scope: ${decision.needed ? "run" : "skip"} - ${decision.reason}`);
  if (outputFile) fs.appendFileSync(outputFile, `needed=${decision.needed}\n`);
}
