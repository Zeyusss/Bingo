// Fast unit tests that mock Prisma, Redis and Stripe. No database needed.
// Run with: npm run test:unit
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
    // admin-ui imports its own modules as "@/utils/...", which its tsconfig maps to
    // "./src/*" and only the Next build resolves. Scoped to admin-ui on purpose:
    // user-ui and seller-ui declare the same "@/*" alias against their own src, so
    // this entry is the admin-ui one and a spec that renders a component from
    // either of the other two has to add its own. No file in those two apps uses
    // "@/" today (checked 2026-12-09), which is why one entry is enough here and
    // why a second one would be ambiguous rather than helpful.
    "^@/(.*)$": "<rootDir>/apps/admin-ui/src/$1",
  },
};
