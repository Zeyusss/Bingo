// The Node floor, enforced inside the jest process.
//
// `npm run test:unit` starts with scripts/check-node-version.js, so the suite refused to
// run on a Node the repository does not target - but only through that wrapper. `npx
// jest`, or a single spec run by hand, skipped it and reported green on any Node at all,
// and that green is not evidence about the runtime that decides a merge.
//
// A jest `globalSetup` would have been the tidier place for it and does not work in this
// repository: adding any globalSetup - measured with an empty one on master - breaks the
// .tsx transform here, and every .tsx spec fails before a test runs. So the check is
// called from scripts/jest-syntactic-transform.js instead, which is the one place every
// spec in the unit and integration suites passes through.
//
// One source of truth for the floor: the versions and the wording come from
// scripts/check-node-version.js, and nothing here repeats them.
const { refusalForThisNode } = require("./check-node-version");

// Thrown rather than printed. A printed warning scrolls past and the run is still green;
// a failed globalSetup runs no spec and exits non-zero, which is the only shape that
// cannot be mistaken for a passing suite.
const refuseIfUnsupported = (actual = process.versions.node) => {
  const refusal = refusalForThisNode(actual);
  if (refusal) throw new Error(refusal);
};

module.exports = { refuseIfUnsupported };
