// The Node floor, checked here because this project carries its own jest config.
//
// The root unit and integration suites get this from scripts/jest-syntactic-transform.js, which
// every spec there passes through; this project's transform is @swc/jest with its own .spec.swcrc,
// so it loads neither the transform nor the guard. `npm run test:unit` is guarded by
// scripts/check-node-version.js, but that guards the wrapper: `npx jest -c
// apps/auth-service/jest.config.cts`, or a single spec run by hand, never sees it and reports green
// on any Node - a green that is not evidence about the runtime CI uses.
//
// Loading the config is the point every run of this project passes through, before any spec is
// collected, so the refusal fails the run with no spec executed. A jest `globalSetup` was measured
// to break the .tsx transform in this repository, which is why the root suites put the same check
// in their transform instead; a project config file has no such effect, and the check runs earlier.
require('../../scripts/jest-node-floor').refuseIfUnsupported();

const { readFileSync } = require('fs');

// Reading the SWC compilation config for the spec files
const swcJestConfig = JSON.parse(
  readFileSync(`${__dirname}/.spec.swcrc`, 'utf-8')
);

// Disable .swcrc look-up by SWC core because we're passing in swcJestConfig ourselves
swcJestConfig.swcrc = false;

module.exports = {
  displayName: 'auth-service',
  preset: '../../jest.preset.js',
  testEnvironment: 'node',
  transform: {
    '^.+\\.[tj]s$': ['@swc/jest', swcJestConfig]
  },
  moduleFileExtensions: ['ts', 'js', 'html'],
  coverageDirectory: 'test-output/jest/coverage'
};
