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
// are on, and the command that installs the pinned one - and it can be overridden
// with ALLOW_UNSUPPORTED_NODE=1 when you meant it.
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
const mismatch = ({ required, actual, allowOverride = false }) => {
  if (allowOverride) return null;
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
    `\nInstall the pinned version: nvm install ${pinned} && nvm use ${pinned}` +
    `\nIf you meant to run on this Node anyway: ALLOW_UNSUPPORTED_NODE=1 npm run test:unit`
  );
};

// The refusal for the Node running this process, or null. Both entry points call this,
// so the floor and the wording live here and nowhere else; `actual` is a parameter only
// so a test can drive every answer without changing the process.
const refusalForThisNode = (actual = process.versions.node) =>
  mismatch({
    required: readRequirement(),
    actual,
    allowOverride: process.env.ALLOW_UNSUPPORTED_NODE === "1",
  });

const main = () => {
  const message = refusalForThisNode();
  if (!message) return;
  console.error(`\n${message}\n`);
  process.exit(1);
};

module.exports = { mismatch, refusalForThisNode, readRequirement, parseVersion, JEST_ESM_MIN };

if (require.main === module) main();
