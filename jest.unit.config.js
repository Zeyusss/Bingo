// Fast unit tests that mock Prisma, Redis and Stripe. No database needed.
// Run with: npm run test:unit
module.exports = {
  testEnvironment: "node",
  roots: ["<rootDir>/tests/unit"],
  transform: {
    // .tsx too: the address picker and other UI components need a render test
    "^.+\\.tsx?$": [
      "ts-jest",
      {
        diagnostics: false,
        tsconfig: { isolatedModules: true, importHelpers: false, jsx: "react-jsx" },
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
    // UI code imports its own modules as "apps/user-ui/...", which only the Next
    // build resolves; map it so a UI component can be rendered in a test.
    "^apps/(.*)$": "<rootDir>/apps/$1",
    // UI components import the shared package as "packages/ui", which the Next
    // build resolves through tsconfig paths.
    "^packages/(.*)$": "<rootDir>/packages/$1",
  },
};
