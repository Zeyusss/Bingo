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
    // sanitize-html 2.18 pulls htmlparser2 12, which is ESM-only; compile it for Jest
    "^.+\\.js$": [
      "ts-jest",
      {
        diagnostics: false,
        tsconfig: { allowJs: true, isolatedModules: true, importHelpers: false },
      },
    ],
  },
  // transform only the htmlparser2 subtree (ESM), leave the rest of node_modules alone
  transformIgnorePatterns: ["^((?!htmlparser2).)*node_modules((?!htmlparser2).)*$"],
  moduleNameMapper: {
    "^@packages/(.*)$": "<rootDir>/packages/$1",
  },
};
