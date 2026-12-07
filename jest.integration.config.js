// Tests that need a real MongoDB replica set. The release's transaction behaviour
// cannot be observed through mocks: whether the driver attaches the session to a
// raw command is the thing under test.
//
// Not part of `npm run test:unit` (that suite mocks Prisma and needs no database).
// Run with: MONGO_TEST_URL='mongodb://localhost:27017/bingo_test?replicaSet=rs0&directConnection=true' npm run test:integration
module.exports = {
  testEnvironment: "node",
  roots: ["<rootDir>/tests/integration"],
  testMatch: ["**/*.spec.ts"],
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
