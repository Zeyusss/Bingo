#!/usr/bin/env node
/**
 * The step after the identity gate: turn its two step outputs into one of three answers.
 *
 * The range used to be read out of the identity run's log with a sed that matched one of its two
 * success sentences and not the other, and check-commit-identity.js has more than one honest way to
 * end. Its "nothing in this range is this run's to judge - every commit in it
 * is already master's" is a run that measured a range and found nothing in it to judge, and the sed
 * did not understand it, so this step printed "the identity step reported no range, so this measured
 * nothing" - a claim about a measurement nobody had failed to take - and exited 2 on a clean pull.
 *
 * The gate now publishes `range=` and `judged=` to `$GITHUB_OUTPUT`, and this reads them. Three
 * states, three answers, and none of them asserts more than it knows:
 *
 *   no range at all        exit 2 - the gate published nothing, so this step has nothing to check
 *                          against. That is a broken step, and it says so rather than concluding
 *                          that a measurement was taken.
 *   a range, judged 0      exit 0 - the identity run judged no commit in that range, so there is no
 *                          message to check. Said out loud: a silent pass here is how "nothing to
 *                          judge" comes to read as "checked and clean".
 *   a range, judged > 0    the attribution checker runs on it, and its exit code is this one's.
 *
 *   node scripts/identity-range-step.mjs --range <range> --judged <n> [--checker <path>]
 */
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));

const argOf = (argv, name, fallback = "") => {
  const at = argv.indexOf(name);
  return at === -1 ? fallback : String(argv[at + 1] ?? "");
};

export const main = (argv = []) => {
  const range = argOf(argv, "--range").trim();
  const judged = argOf(argv, "--judged").trim();
  const checker = argOf(argv, "--checker", path.join(HERE, "check-attribution-names.js"));

  if (range === "") {
    console.error(
      "identity-range-step: the identity step published no range for this run, so this step has no range to check. " +
        "That is a broken step rather than an empty range - an empty range is reported by the gate itself, with the range named - " +
        "so this exits 2 rather than reporting that nothing was measured.",
    );
    return 2;
  }

  if (judged === "0") {
    console.log(
      `identity-range-step: the identity run judged no commit in ${range}, so there is no commit message to check here. ` +
        "That is not a clean range: every commit in it is already master's, which the identity step names on its own line.",
    );
    return 0;
  }

  console.log(`identity-range-step: checking the commit messages in ${range} (${judged} commit(s) judged)`);
  const result = spawnSync(process.execPath, [checker, "--range", range], { stdio: "inherit" });
  return result.status ?? 2;
};

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
