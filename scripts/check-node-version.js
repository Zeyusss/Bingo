// Refuse to run the unit suite on a Node the repository does not target.
//
// The reason is not that an older runtime breaks the suite - it does not,
// reliably: this box runs Node 22 and the sanitize-html suites pass here. The
// reason is evidence. CI pins Node from .nvmrc (`node-version-file: .nvmrc` in
// the unit job) and runs the suite on that version, so a green local run on a
// different Node is weaker than it looks: it can pass or fail for reasons that
// do not apply to the runtime that decides whether the PR merges. A failure on
// the wrong Node sends people after a defect that is not in the tree.
//
// So this says only what it knows - which Node .nvmrc asks for, which one you
// are on, and the command that installs the pinned one.
//
// The one way past it is `ALLOW_UNSUPPORTED_NODE=<reason>`, and the shape of that
// variable is the whole of this file's escape policy. It used to be a bare flag:
// `=1` stood the refusal aside before anything was compared and printed nothing at
// all, so a wrong major passed silently. It cannot be an argument, either - the second
// entry point below runs inside a jest worker whose argv is jest's own, so a flag typed
// on the jest command reaches it only in a single-file in-band run, and jest tolerates
// an unknown flag without saying so. The environment reaches both entry points, so the
// environment stays, and what changes is that it must carry a reason: a value that is a
// boolean, or too short to be a sentence about why, is refused by name, and an accepted
// reason prints a warning on the run naming the Node found, the Node pinned and the
// reason. A run that stood the check aside now says so where a reader will see it.
//
// It cannot help a checkout with no node_modules (npm ci has to run first).
//
// It guards two entry points, and they read the same decision: this file's own
// `node scripts/check-node-version.js`, which `npm run test:unit` starts with, and
// `scripts/jest-node-floor.js`, which `scripts/jest-syntactic-transform.js` calls once
// per process. The second one exists because the first covered only the npm wrapper:
// `npx jest` bypassed it, so a spec run by hand on a Node the repository does not target
// reported green with nothing saying otherwise.
//
// It does not reach every jest project. `apps/auth-service` runs its specs through
// @swc/jest under jest.preset.js and loads neither the transform nor this file, so a spec
// there would run on any Node; that project has no specs today, and the gap is a queue
// row rather than something this comment can promise away.
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const NVMRC = path.join(ROOT, ".nvmrc");

// Jest can require ES modules natively only from Node 24.9. .nvmrc names a major
// alone ("24"), so the floor cannot come from the file: it is recorded here, and
// it applies only while the pinned major is the one it was measured on. If
// .nvmrc ever names a minor, that minor is compared as well and the stricter of
// the two wins.
const JEST_ESM_MIN = { major: 24, minor: 9 };

const parseVersion = (text) => {
  const match = /^v?(\d+)(?:\.(\d+))?/.exec(String(text).trim());
  if (!match) throw new Error(`.nvmrc does not name a version: ${JSON.stringify(text)}`);
  return { major: Number(match[1]), minor: match[2] === undefined ? null : Number(match[2]) };
};

const readRequirement = (root = ROOT) => parseVersion(fs.readFileSync(path.join(root, ".nvmrc"), "utf8"));

const below = (actual, floor) =>
  actual.major < floor.major || (actual.major === floor.major && actual.minor < floor.minor);

// The message to print, or null when the runtime is one the repository targets.
// Kept pure so a test can drive every answer without changing the process.
const mismatch = ({ required, actual }) => {
  const running = parseVersion(String(actual));

  const wrongMajor = running.major !== required.major;
  const belowPinnedMinor =
    required.minor !== null && running.major === required.major && running.minor < required.minor;
  const belowEsmFloor =
    required.major === JEST_ESM_MIN.major && below(running, JEST_ESM_MIN) && !wrongMajor;

  if (!wrongMajor && !belowPinnedMinor && !belowEsmFloor) return null;

  const pinned = required.minor === null ? `${required.major}` : `${required.major}.${required.minor}`;
  const floorNote =
    belowEsmFloor && !belowPinnedMinor
      ? `\nNode ${JEST_ESM_MIN.major}.${JEST_ESM_MIN.minor} is the floor for the unit suite's ES-module path; ${pinned} alone does not pin a minor.`
      : "";
  return (
    `This repository targets Node ${pinned}, read from .nvmrc at the repository root, and you are running Node ${String(actual)}.` +
    floorNote +
    `\nCI runs the unit suite on the Node .nvmrc pins, so a run on a different one is weaker evidence than it looks.` +
    `\nInstall the pinned version: nvm install ${pinned} && nvm use ${pinned}`
  );
};

// The values an inherited variable carries when it was set to mean "on" rather than to say why.
const NOT_A_REASON = /^(0|1|true|false|yes|no|y|n|on|off|allow|override)$/i;
// Short enough to be a word rather than a sentence about why this run is off the pinned runtime.
const MIN_REASON = 12;

// What the environment says about standing the refusal aside: null when it says nothing, a reason
// when it says something usable, and a refusal when it says something that is not one.
const allowanceFor = (raw) => {
  if (raw === undefined) return null;
  const reason = String(raw).trim();
  if (NOT_A_REASON.test(reason) || reason.length < MIN_REASON) {
    return {
      refusal:
        `ALLOW_UNSUPPORTED_NODE is ${JSON.stringify(raw)}, which is not a reason a reader can check. ` +
        `Give the reason this run is on a Node the repository does not target - it is printed on the run - ` +
        `as in: ALLOW_UNSUPPORTED_NODE="no nvm on this box" npm run test:unit`,
    };
  }
  return { reason };
};

// Printed once for the same runtime and reason, per process. The call is memoised per worker, so a
// jest run shows one of these per worker rather than one per spec - suppressed here by identity
// rather than deduplicated across processes, because a cross-process marker is a file with its own
// failure modes and a warning that repeats for a different reason is information, not noise.
let lastAnnounced = null;
const announce = (reason, actual) => {
  const identity = `${String(actual)}::${reason}`;
  if (lastAnnounced === identity) return;
  lastAnnounced = identity;
  const required = readRequirement();
  const pinned = required.minor === null ? `${required.major}` : `${required.major}.${required.minor}`;
  // The leading newline is load-bearing: jest prints its own output mid-line, and a workflow command
  // is only read as one at the start of a line.
  // stdout, not stderr: the override is read off a step's output by tools/run-main-gates.mjs, which
  // captures stdout and discards stderr on a step that passed - the one case this line exists for.
  // A workflow command is read from either stream, so nothing is lost by printing it here.
  console.log(
    `\n::warning::ALLOW_UNSUPPORTED_NODE overrode the runtime: the unit suite is running on Node ${String(actual)} and this repository targets Node ${pinned}; the variable says why: ${reason}. This run is not evidence about the pinned runtime.`,
  );
};

// The refusal for the Node running this process, or null. Both entry points call this,
// so the floor, the wording and the escape policy live here and nowhere else; `actual` is a
// parameter only so a test can drive every answer without changing the process.
const refusalForThisNode = (actual = process.versions.node) => {
  const refusal = mismatch({ required: readRequirement(), actual });
  // Nothing to stand aside from. The allowance used to be read first, which made a bare value refuse
  // a run that was on the pinned Node - telling a reader to justify a runtime that was not wrong -
  // and made a usable reason print "not evidence about the pinned runtime" about a run that was
  // exactly that. The escape only ever answers a mismatch.
  if (!refusal) return null;
  const allowance = allowanceFor(process.env.ALLOW_UNSUPPORTED_NODE);
  if (allowance?.refusal) return allowance.refusal;
  if (allowance?.reason) {
    announce(allowance.reason, actual);
    return null;
  }
  return refusal;
};

const main = () => {
  const message = refusalForThisNode();
  if (!message) return;
  console.error(`\n${message}\n`);
  process.exit(1);
};

module.exports = { mismatch, allowanceFor, refusalForThisNode, readRequirement, parseVersion, JEST_ESM_MIN };

if (require.main === module) main();
