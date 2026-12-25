#!/usr/bin/env node
// Type-check everything the way CI does, with the same guards, so a local run
// answers the question a dev is actually asking ("would CI pass?") instead of a
// different one. Run it with: npm run typecheck
//
// It covers all three of CI's type-check steps, as scripts/typecheck-lib.js plans
// them: every backend service from its own tsconfig.app.json, every *-ui app from
// its own tsconfig.json (the project `next build` uses), and the three package
// projects CI compiles of their own - packages/ui and packages/utils because no
// service project compiles them, packages/libs because a changed path there needs
// a project to map to. That is seventeen steps today - eleven services, three UI
// apps, three package projects - and
// the run prints how many it checked, so compare that number against planFor in
// typecheck-lib.js rather than against this sentence. This paragraph said "both
// CI type-check steps" for months after the UI apps became a third one, and a
// comment that undercounts its own gate is how a green run gets read as covering
// less than it does.
const { execFileSync } = require("node:child_process");
const { readFileSync, readdirSync, existsSync } = require("node:fs");
const { join, dirname } = require("node:path");

const {
  PRISMA_CLIENT,
  clientPrecondition,
  planFor,
  problemsFor,
  problemsForBrowserPackage,
} = require("./typecheck-lib");

const root = join(__dirname, "..");

// The compiler is run through this Node process, not through npx: npx is a shell
// shim that does not exist on Windows, and its failure used to be caught as
// "tsc exited non-zero", which reported every service as having type errors
// whether it did or not.
const tscBin = join(dirname(require.resolve("typescript/package.json")), "bin", "tsc");

const services = readdirSync(join(root, "apps"), { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name);

const { checked, skipped } = planFor(services);

const clientPath = join(root, PRISMA_CLIENT);
const clientText = existsSync(clientPath) ? readFileSync(clientPath, "utf8") : null;

// Asked before the first project is compiled, because the answer decides whether any project
// verdict below would mean anything. A run with no client reports fifteen failing projects and
// says nothing about the code, and a run with a client older than the schema reports the fields
// that schema added as errors in files nobody touched; this says the one true thing instead.
const precondition = clientPrecondition({ clientText });
if (precondition.refuse) {
  console.error(precondition.message);
  process.exit(1);
}

let failed = 0;

const runTsc = (config) => {
  try {
    const output = execFileSync(process.execPath, [tscBin, "-p", config, "--noEmit", "--listFiles"], {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
    return { status: 0, output: String(output ?? "") };
  } catch (error) {
    return {
      status: typeof error.status === "number" ? error.status : 1,
      output: String(`${error.stdout ?? ""}${error.stderr ?? ""}`),
    };
  }
};

const report = (name, problems, output) => {
  if (problems.length === 0) return;
  failed += 1;
  for (const problem of problems) console.error(`error: ${problem}`);
  for (const line of output.split("\n").filter((l) => l.includes("error TS")).slice(0, 20)) {
    console.error(`  ${line}`);
  }
};

for (const name of skipped) {
  console.warn(`warning: ${name} is not type-checked (known backlog)`);
}

for (const step of checked) {
  process.stdout.write(`type-checking ${step.config}\n`);
  const { status, output } = runTsc(step.config);
  const problems =
    step.kind === "service"
      ? problemsFor({ name: step.name, status, output })
      : problemsForBrowserPackage({ name: step.name, status, output, source: step.source });
  report(step.name, problems, output);
}

if (failed > 0) {
  console.error(`\n${failed} project(s) failed the type-check gate.`);
  process.exit(1);
}
console.log(
  `\nEvery project the gate covers type-checked: ${checked.length} of them, against a client generated from this schema.`,
);
