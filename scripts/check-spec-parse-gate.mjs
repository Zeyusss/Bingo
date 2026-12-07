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
import { existsSync, rmSync, writeFileSync } from "node:fs";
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
const SAMPLES = [
  "tests/unit/user-events-write-retry.spec.ts",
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
