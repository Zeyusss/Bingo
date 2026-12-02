// Fast unit tests that mock Prisma, Redis and Stripe. No database needed.
// Run with: npm run test:unit
module.exports = {
  testEnvironment: "node",
  roots: ["<rootDir>/tests/unit"],
  transform: {
    "^.+\\.ts$": [
      "ts-jest",
      {
        diagnostics: false,
        tsconfig: { isolatedModules: true, importHelpers: false },
      },
    ],
  },
  moduleNameMapper: {
    "^@packages/(.*)$": "<rootDir>/packages/$1",
  },
};
