// The parse gate's sample list is a promise about the samples: "a failure here means the config changed
// rather than the environment". These cases drive the gate itself, through its exit code, because a
// scanner returning "no mock found" and the gate refusing the sample are two different claims and only
// the second one is the gate.
//
// The case that matters is the reviewer's: a sample whose only mock is commented out, plus a real import
// of the module. A text scan for the module's name and for `jest.mock(` beside it passes that sample, and
// the gate then goes to jest and dies on the missing generated client - the red the sample list exists to
// stop. The names are read from the syntax tree instead, where a comment is trivia and has no node.
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const REPO = path.join(__dirname, "../..");
const GATE = path.join(REPO, "scripts/check-spec-parse-gate.mjs");
const SAMPLE = "tests/unit/fixture-sample.spec.ts";

// The gate is copied into a tree of its own and its SAMPLES array is pointed at one fixture sample. The
// copy is read at run time rather than checked in, so the case tests the real gate and not a duplicate of
// it that would keep passing after the real one changed. The tree lives inside the repository because the
// gate resolves `typescript` and the jest config upward from its own directory.
const tree = (sampleText: string) => {
  const dir = fs.mkdtempSync(path.join(REPO, ".parse-gate-fixture-"));
  fs.mkdirSync(path.join(dir, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(dir, "tests/unit"), { recursive: true });
  const source = fs.readFileSync(GATE, "utf8");
  const rewritten = source.replace(/const SAMPLES = \[[^\]]*\];/, `const SAMPLES = ["${SAMPLE}"];`);
  if (rewritten === source) throw new Error("the SAMPLES array was not found in the gate - update this case");
  fs.writeFileSync(path.join(dir, "scripts/check-spec-parse-gate.mjs"), rewritten);
  fs.writeFileSync(path.join(dir, SAMPLE), sampleText);
  return dir;
};

const run = (sampleText: string) => {
  const dir = tree(sampleText);
  try {
    return spawnSync(process.execPath, ["scripts/check-spec-parse-gate.mjs"], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, ALLOW_UNSUPPORTED_NODE: "the gate's own Node floor is not what this case is about" },
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

it("refuses a sample whose mock is commented out, which a text scan would have passed", () => {
  const result = run(
    [
      '// jest.mock("@packages/libs/prisma", () => ({}));',
      'import prisma from "@packages/libs/prisma";',
      'it("reads a row", () => { expect(prisma).toBeTruthy(); });',
      "",
    ].join("\n"),
  );

  // The exit code, not the message alone: a refusal is `process.exit(1)`, not a line a later arm can
  // overwrite.
  expect(result.status).toBe(1);
  expect(result.stderr).toContain("needs a database client");
});

it("accepts the same sample when the mock is real, and refuses it when the import is mocked but another is not", () => {
  const mocked = run(
    [
      'jest.mock("@packages/libs/prisma", () => ({}));',
      'import prisma from "@packages/libs/prisma";',
      'it("reads a row", () => { expect(prisma).toBeTruthy(); });',
      "",
    ].join("\n"),
  );
  // Past the premise check the gate goes on to jest, which cannot run in this fixture; what matters here
  // is that the refusal is not what stopped it.
  expect(mocked.stderr).not.toContain("needs a database client");

  const partly = run(
    [
      'jest.mock("@packages/libs/prisma", () => ({}));',
      'import prisma from "@packages/libs/prisma";',
      'const main = require("../../apps/kafka-service/src/main");',
      'it("reads a row", () => { expect(prisma && main).toBeTruthy(); });',
      "",
    ].join("\n"),
  );
  expect(partly.status).toBe(1);
  expect(partly.stderr).toContain("apps/kafka-service/src/main");
});

it("refuses a factory-less mock, which still needs the module it names", () => {
  // The second hole in the same premise, and a different one from the commented-out mock: `jest.mock(name)`
  // with no factory makes jest build the automock by requiring the real module, so the sample needs the
  // machine exactly as an unmocked one does. Measured on Node 22.24: this sample passes a check that only
  // looks for the name, and under the unit config it dies "Cannot find module '.prisma/client/default'" with
  // 0 tests run.
  const result = run(
    [
      'jest.mock("@packages/libs/prisma");',
      'import prisma from "@packages/libs/prisma";',
      'it("reads a row", () => { expect(prisma).toBeTruthy(); });',
      "",
    ].join("\n"),
  );

  expect(result.status).toBe(1);
  expect(result.stderr).toContain("needs a database client");
});
