#!/usr/bin/env node
// Checks the gate itself, not the specs: a spec whose text does not parse must fail
// the unit run, and ordinary specs must still pass under the same config.
//
// Without this, scripts/jest-syntactic-transform.js could be dropped from a config
// and nothing would notice - the suite would go back to passing a broken spec and
// still look green, which is the defect the transform exists to stop.
//
// The fixture is written into tests/unit for the length of the run, because that is
// where the unit config's roots point, and removed afterwards, on failure too. It
// never reaches a commit and never reaches ESLint.
//
// Run with: npm run test:parse-gate
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(join(root, "package.json"));
const jestBin = require.resolve("jest/bin/jest");

const FIXTURE = join(root, "tests/unit/zz-parse-gate-fixture.spec.ts");

// The same shape as the defect that prompted this: a body that reads correctly and
// one closing brace too many. It would pass as a test if it were only transpiled.
const FIXTURE_TEXT = `// Written by scripts/check-spec-parse-gate.mjs. Deleted when it finishes.
describe("parse gate fixture", () => {
  it("would pass if this file parsed", () => {
    expect(1).toBe(1);
  });
});
}));
`;

// Specs that need nothing but the test runner, so a failure here means the config
// changed rather than the environment. If one is renamed, the message says which.
//
// The first sample used to be tests/unit/user-events-write-retry.spec.ts, and it broke the premise it was
// listed under: that spec requires `apps/kafka-service/src/main`, which calls assertPrismaClientMatchesSchema
// at import time, so on a box where `prisma generate` has not run the gate went red for the environment -
// and because the unit chain is `&&`, it took the whole unit run with it. Measured on 2026-12-31: the chain
// stopped here after the three samples and 26 lines of log, and jest never ran, on a tree where
// `jest --listTests` listed 1549 specs. A sample that can fail for the machine cannot tell a config change
// from a missing generated client, which is the one thing this list exists to do.
const SAMPLES = [
  "tests/unit/admin-currency-format.spec.ts",
  "tests/unit/shop-geo-keys.spec.ts",
  "tests/unit/route-guards.spec.ts",
];

const runJest = (paths) => {
  try {
    const stdout = execFileSync(
      process.execPath,
      [jestBin, "-c", "jest.unit.config.js", "--runTestsByPath", ...paths],
      { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    return { failed: false, output: stdout };
  } catch (error) {
    return {
      failed: true,
      output: `${error.stdout ?? ""}${error.stderr ?? ""}`,
    };
  }
};

const fail = (message) => {
  console.error(`parse gate: ${message}`);
  process.exit(1);
};

const missing = SAMPLES.filter((sample) => !existsSync(join(root, sample)));
if (missing.length > 0) fail(`sample spec missing, update SAMPLES: ${missing.join(", ")}`);

// What "needs nothing but the test runner" means, checked rather than promised in a comment. A sample that
// imports the generated client, a Redis client or a database driver can fail for the machine it runs on, and
// its failure then reads as a config change. A sample that mocks the module is not one of those:
// `jest.mock("@packages/libs/prisma", ...)` is a spec that needs nothing, which is why shop-geo-keys stays on
// the list.
//
// It is a parse, not a scan of the text. The first version searched the file for the module's name and for a
// `jest.mock(` beside it, and a reviewer defeated it with a sample whose only mock was commented out:
// `// jest.mock("@packages/libs/prisma")` plus a real `import prisma from "@packages/libs/prisma"` passed the
// check, and the gate then went to jest and died on the missing client - the red this list exists to stop. A
// check that greps for a string is a check a comment satisfies. The names come from the syntax tree instead:
// a comment is trivia and has no node, and a module is a dependency when an import, an export or a
// `require()` names it.
const ts = require("typescript");

const syntaxOf = (file) => ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

const stringArgument = (node) => {
  const first = node.arguments?.[0];
  return first && ts.isStringLiteralLike(first) ? first.text : null;
};

const isJestMock = (node) =>
  ts.isCallExpression(node) &&
  ts.isPropertyAccessExpression(node.expression) &&
  ts.isIdentifier(node.expression.expression) &&
  node.expression.expression.text === "jest" &&
  node.expression.name.text === "mock";

// Every module the sample names as a dependency, and every module it mocks - with whether the mock supplies
// a factory. Comments are not nodes, so neither list can be satisfied by text that is not code.
const modulesOf = (file) => {
  const source = syntaxOf(file);
  const imported = new Set();
  const mocked = new Map();
  const visit = (node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const specifier = node.moduleSpecifier;
      if (specifier && ts.isStringLiteralLike(specifier)) imported.add(specifier.text);
    } else if (ts.isCallExpression(node)) {
      if (isJestMock(node)) {
        const name = stringArgument(node);
        // The second argument is the factory, and it is what makes the mock a stub. Without one jest builds
        // the automock by requiring the real module, so the sample needs the machine exactly as an unmocked
        // one does: measured on Node 22.24, `jest.mock("@packages/libs/prisma")` with no factory dies
        // "Cannot find module '.prisma/client/default'" under the unit config, while the same line with a
        // factory is green.
        if (name) mocked.set(name, node.arguments.length > 1);
      } else if (ts.isIdentifier(node.expression) && ["require", "import"].includes(node.expression.text)) {
        const name = stringArgument(node);
        if (name) imported.add(name);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { imported, mocked };
};

const ENVIRONMENT = [
  { module: "@prisma/client", why: "the generated Prisma client" },
  { module: "client-schema-stamp", why: "the generated-client stamp" },
  { module: "apps/kafka-service/src/main", why: "apps/kafka-service/src/main, which asserts the generated client at import time" },
  { module: "ioredis", why: "a Redis client" },
  { module: "@packages/libs/redis", why: "a Redis client" },
  { module: "mongodb", why: "a database driver" },
  { module: "mongoose", why: "a database driver" },
  { module: "@packages/libs/prisma", why: "a database client" },
];
for (const sample of SAMPLES) {
  const { imported, mocked } = modulesOf(join(root, sample));
  for (const entry of ENVIRONMENT) {
    const names = [...imported].filter((specifier) => specifier.includes(entry.module));
    if (names.length === 0) continue;
    // A module the sample mocks with a factory is not a dependency: the spec runs against a stub and needs
    // nothing from the machine. A factory-less `jest.mock(name)` is not that - it requires the real module to
    // build the automock - so it is refused. The match is on the same specifier string, so a mock of one path
    // does not excuse an import of another that happens to share a word.
    if (names.every((specifier) => mocked.get(specifier) === true)) continue;
    fail(
      `the sample ${sample} needs ${entry.why} (${names.join(", ")}), so a failure there says something about the machine rather than the config. ` +
        `Pick a spec that imports nothing but the runner, or one that mocks what it imports.`,
    );
  }
}
// What the check reports, before any Jest config is involved: a type error is not a
// parse error, so turning type checking on or off cannot widen this gate.
const { describeParseErrors } = require(join(root, "scripts/jest-syntactic-transform.js"));
const typeErrorSource = 'const wrong: number = "not a number";\n';
const syntaxErrorSource = "describe(\"x\", () => { it(\"y\", () => { }); });\n}));\n";
if (describeParseErrors(typeErrorSource, "type-error.ts") !== null) {
  fail("a type error was reported as a parse error, so the gate is not syntax-only");
}
const reported = describeParseErrors(syntaxErrorSource, "syntax-error.ts") ?? "";
if (!/error TS1\d{3}/.test(reported)) {
  fail("a syntax error was not reported by the parse check");
}
console.log("parse gate: the check reports syntax and not type errors, whatever the tsconfig says");

let exitCode = 0;
try {
  // A previous run killed mid-flight would leave the fixture behind; it would break
  // every later suite run, so it is cleared before and after.
  rmSync(FIXTURE, { force: true });
  writeFileSync(FIXTURE, FIXTURE_TEXT);

  const broken = runJest([FIXTURE]);
  if (!broken.failed) {
    console.error("parse gate: a spec that does not parse passed the unit run.");
    console.error("parse gate: the config is not using scripts/jest-syntactic-transform.js.");
    exitCode = 1;
  } else if (!/error TS1\d{3}/.test(broken.output)) {
    console.error("parse gate: the broken spec failed, but not with a TypeScript parse error:");
    console.error(broken.output.split("\n").slice(0, 20).join("\n"));
    exitCode = 1;
  } else {
    const reported = broken.output.match(/error TS1\d{3}[^\n]*/g) ?? [];
    console.log(`parse gate: a spec that does not parse fails the unit run (${reported[0].trim()})`);
  }

  if (exitCode === 0) {
    const samples = runJest(SAMPLES.map((sample) => join(root, sample)));
    if (samples.failed) {
      console.error("parse gate: ordinary specs no longer pass under this config:");
      console.error(samples.output.split("\n").slice(-15).join("\n"));
      exitCode = 1;
    } else {
      console.log(`parse gate: ${SAMPLES.length} ordinary specs still pass under the same config`);
    }
  }
} finally {
  rmSync(FIXTURE, { force: true });
}

process.exit(exitCode);
