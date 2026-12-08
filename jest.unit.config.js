// Fast unit tests that mock Prisma, Redis and Stripe. No database needed.
// Run with: npm run test:unit
// Pinned: a date rendered in the runner zone must read the same in CI as on a developer box.
process.env.TZ = "Africa/Cairo";

module.exports = {
  testEnvironment: "node",
  roots: ["<rootDir>/tests/unit"],
  transform: {
    // .tsx too: the address picker and other UI components need a render test.
    // The transform is this repo's, not ts-jest's directly: it fails a spec that does
    // not parse before ts-jest transpiles it, so a spec with a syntax error cannot
    // pass here. Why that is not a ts-jest option, and why the check must not depend
    // on `isolatedModules` below, is at the top of scripts/jest-syntactic-transform.js.
    "^.+\\.tsx?$": [
      "<rootDir>/scripts/jest-syntactic-transform.js",
      {
        tsconfig: { isolatedModules: true, importHelpers: false, jsx: "react-jsx" },
      },
    ],
    // sanitize-html 2.18 pulls htmlparser2 12, which is ESM-only; compile it for Jest
    "^.+\\.js$": [
      "<rootDir>/scripts/jest-syntactic-transform.js",
      {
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
