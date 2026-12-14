#!/usr/bin/env node
// Run a mutation and refuse to believe it unless the file actually changed.
//
// Twice in one session a mutation "survived" and both times the mutation had not
// happened: the anchor string did not match the file, and a string replace that
// matches nothing returns the input unchanged. The spec then ran against the
// unmutated file, passed, and the report said the guard did not catch the bug -
// which is the one conclusion a mutation exists to establish. The difference
// between "the case does not reach this line" and "the line was never touched" is
// not visible in the spec output. It is visible in the bytes.
//
// So this checks the bytes. Every mutation: the anchor occurs exactly once, the
// file's sha256 changes after the write, the spec fails, every expected case name
// appears among the failures, and the file is restored to the hash it started
// with. Any of those failing is a finding, and a finding is a non-zero exit.
//
//   node scripts/mutation-check.js plan.json [--dry] [--json]
//
// The plan is a JSON file:
//   {
//     "mutations": [
//       {
//         "name": "drop the footer",
//         "file": "apps/user-ui/src/app/(routes)/our-team/page.tsx",
//         "find": "<Footer />",
//         "replace": "",
//         "spec": "tests/unit/about-founder-surface.spec.tsx",
//         "expect": ["ends with the site footer"]
//       }
//     ]
//   }
//
// `find` is exact text, not a pattern: a regex is a second way for a mutation to
// quietly not happen. `expect` may be empty, and then the spec failing is enough.
// --dry checks the anchor and the write without running jest, which is what a
// plan of ten mutations is checked with before it costs ten suite runs.
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { spawnSync } = require("child_process");

const ROOT = path.join(__dirname, "..");
const hash = (text) => crypto.createHash("sha256").update(text).digest("hex");

function loadPlan(file) {
  const plan = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!Array.isArray(plan.mutations) || plan.mutations.length === 0) {
    throw new Error(`${file}: no mutations`);
  }
  return plan.mutations;
}

function runSpec(spec) {
  const result = spawnSync("npx", ["jest", "-c", "jest.unit.config.js", spec, "--silent"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  // jest writes its summary to stderr; a plan that read only stdout would see an
  // empty run and call it a pass, which is the same mistake one layer down.
  return { status: result.status, output: `${result.stdout ?? ""}\n${result.stderr ?? ""}` };
}

/**
 * The file operations, so a case can make one of them fail on purpose.
 *
 * Three of this script's findings - the post-write hash, the restore hash, and a plan whose
 * mutation changes bytes without reding a case - are the ones nothing would notice if they stopped
 * being reported. Injecting the seams is what lets a case pin them; without it they are claims.
 */
const realDeps = {
  read: (file) => fs.readFileSync(file, "utf8"),
  write: (file, text) => fs.writeFileSync(file, text),
  runSpec,
  /** Non-empty output means the file already carries changes a plan did not make. */
  dirty: (file) => {
    const result = spawnSync("git", ["diff", "--quiet", "--", file], { cwd: ROOT, encoding: "utf8" });
    return result.status !== 0;
  },
};

function checkOne(mutation, { dry, deps = realDeps }) {
  const file = path.join(ROOT, mutation.file);
  const original = deps.read(file);
  const before = hash(original);
  const findings = [];

  const occurrences = original.split(mutation.find).length - 1;
  if (occurrences !== 1) {
    findings.push(
      `anchor occurs ${occurrences} times in ${mutation.file} (exactly one required) - the mutation would not have happened`,
    );
    return { name: mutation.name, findings, mutated: false };
  }

  const mutated = original.replace(mutation.find, mutation.replace);
  if (hash(mutated) === before) {
    findings.push(`the replacement leaves ${mutation.file} byte-identical - the mutation would not have happened`);
    return { name: mutation.name, findings, mutated: false };
  }

  if (dry) return { name: mutation.name, findings, mutated: true };

  deps.write(file, mutated);
  try {
    if (hash(deps.read(file)) === before) {
      findings.push(`${mutation.file} did not change on disk after the write`);
      return { name: mutation.name, findings, mutated: false };
    }
    const { status, output } = deps.runSpec(mutation.spec);
    if (status === 0) {
      findings.push(`${mutation.spec} stayed green - the mutation survived`);
    } else {
      for (const expected of mutation.expect ?? []) {
        if (!output.includes(expected)) {
          findings.push(`${mutation.spec} failed, but not on "${expected}"`);
        }
      }
    }
  } finally {
    deps.write(file, original);
  }

  const after = hash(deps.read(file));
  if (after !== before) findings.push(`${mutation.file} was not restored (${before.slice(0, 8)} -> ${after.slice(0, 8)})`);
  return { name: mutation.name, findings, mutated: true };
}

/**
 * The files a plan is about to rewrite, where a run could not tell its own mutation from your work.
 *
 * A run killed between the write and the restore leaves the mutation on disk, and the next run
 * would report "anchor occurs 0 times" - a finding about the anchor rather than about the file
 * somebody has to look at. Refusing to start is cheaper than a repair path, and it fails in the
 * direction that makes a person look at the file.
 */
function preflight(mutations, deps = realDeps) {
  return [...new Set(mutations.map((mutation) => mutation.file))].filter((file) => deps.dirty(file));
}

function main() {
  const args = process.argv.slice(2);
  const planPath = args.find((arg) => !arg.startsWith("--"));
  const dry = args.includes("--dry");
  const asJson = args.includes("--json");
  if (!planPath) {
    console.error("usage: node scripts/mutation-check.js plan.json [--dry] [--json]");
    process.exit(2);
  }

  const mutations = loadPlan(planPath);

  const dirty = preflight(mutations, realDeps);
  if (dirty.length > 0) {
    console.error(
      `mutation-check: refusing to start - ${dirty.join(", ")} already carries uncommitted changes, so a run could leave a mutation behind with nothing to tell it apart from your work`,
    );
    process.exit(2);
  }

  const results = mutations.map((mutation) => checkOne(mutation, { dry }));
  const findings = results.flatMap((result) => result.findings.map((finding) => ({ name: result.name, finding })));

  if (asJson) {
    console.log(JSON.stringify({ dry, mutations: results.length, findings }, null, 2));
  } else {
    for (const result of results) {
      const status = result.findings.length === 0 ? (dry ? "anchor ok" : "red on the case") : "FINDING";
      console.log(`${status.padEnd(16)} ${result.name}`);
      for (const finding of result.findings) console.log(`                 ${finding}`);
    }
    console.log(
      findings.length > 0
        ? `mutation-check: ${findings.length} finding(s) across ${results.length} mutation(s)`
        : dry
          ? `mutation-check: ${results.length} anchor(s) resolve and ${results.length} write(s) change bytes; no spec was run, so nothing here says a case would red`
          : `mutation-check: ${results.length} mutation(s), every anchor matched and every case red`,
    );
  }
  process.exit(findings.length === 0 ? 0 : 1);
}

// Exported for tests/unit/mutation-check-script.spec.ts: the findings that are hardest to make
// happen from the command line are the ones worth pinning directly.
module.exports = { checkOne, preflight, realDeps, hash };

if (require.main === module) main();
