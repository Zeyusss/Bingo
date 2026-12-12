// Tests that need a real MongoDB replica set. The release's transaction behaviour
// cannot be observed through mocks: whether the driver attaches the session to a
// raw command is the thing under test.
//
// Not part of `npm run test:unit` (that suite mocks Prisma and needs no database).
// Run with: MONGO_TEST_URL='mongodb://localhost:27017/bingo_test?replicaSet=rs0&directConnection=true' npm run test:integration
// Or let scripts/integration-with-mongo.js start a single-node set and fill that URL in:
// `npm run test:integration:mongo`. The database name in the URL is not optional -
// createIndexes answers InvalidNamespace (code 73) without one.
//
// What a run costs, measured, so a box with a broken install can decide instead of guessing:
// the replica set plus one spec file is about four seconds of wall clock once the binary is
// cached, so there is no reason to route around a missing install. The npm packages are small -
// mongodb-memory-server and -core together are under 1 MB here - and the disk is the mongod
// binary, 212 MB, downloaded on first use: either into node_modules/.cache/mongodb-memory-server
// or, when the package cannot resolve a cache dir there (a symlinked node_modules does this),
// into ~/.cache/mongodb-binaries. The file is mongod-x64-ubuntu-8.2.11 either way. A fresh
// install's total was reported at about 229 MB; that figure is not verified here, and the binary
// is the part that matters. If `node_modules/mongodb-memory-server` is a dangling symlink,
// install the package wherever that link points rather than reinstalling the repo -
// /tmp/mongotest has been that path here.
//
// STRIPE_SECRET_KEY must be set, to any value, or every spec in this directory fails before
// its first case: apps/order-service/src/controllers/order/shared.ts builds a Stripe client
// at module load, so a missing key surfaces as "Neither apiKey nor config.authenticator
// provided" at import. That reads like a broken harness and is a missing variable:
// `STRIPE_SECRET_KEY=sk_test_dummy npm run test:integration:mongo`.
module.exports = {
  testEnvironment: "node",
  roots: ["<rootDir>/tests/integration"],
  testMatch: ["**/*.spec.ts"],
  // Every live spec closes the handles it opened, in its own registry, after its
  // last test. A fully green run of this config once hung the CI job to its
  // 40-minute timeout: the suite printed "17 suites, 139 tests, 20 seconds", then
  // "Jest did not exit one second after the test run has completed", and nothing
  // else for the remaining 37 minutes. The cause was the lazyConnect singleton in
  // `@packages/libs/redis`, opened by the first spec that drove code touching
  // Redis and closed by nobody, so the event loop never drained. A cancelled run
  // is not a green run, so a passing suite could not merge anything. See the file
  // itself for why --forceExit is not the answer and why this runs per file.
  setupFilesAfterEnv: [
    "<rootDir>/scripts/jest-integration-close-handles.js",
    // The database-name guard. A suite that empties collections may only run against a
    // database whose name carries the word test; this refuses the rest before any test
    // body runs. tests/support/test-database.ts carries the reason and the marker.
    "<rootDir>/tests/support/test-database-guard.ts",
  ],
  // A replica set takes a moment to elect itself, and the first run of the day may
  // wait on the mongod binary.
  testTimeout: 120000,
  // A run that executes nothing, or that skips a case, is not a pass: see the
  // reporter for why that is a failure here rather than a note.
  reporters: ["default", "<rootDir>/scripts/jest-integration-floor.js"],
  transform: {
    // The same transform as the unit config, for the same reason: an integration spec
    // that does not parse must fail instead of running on a best-effort transpile.
    // scripts/jest-syntactic-transform.js carries the explanation.
    "^.+\\.tsx?$": [
      "<rootDir>/scripts/jest-syntactic-transform.js",
      {
        tsconfig: { isolatedModules: true, importHelpers: false },
      },
    ],
  },
  moduleNameMapper: {
    "^@packages/(.*)$": "<rootDir>/packages/$1",
    "^apps/(.*)$": "<rootDir>/apps/$1",
    "^packages/(.*)$": "<rootDir>/packages/$1",
  },
};
