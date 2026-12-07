// The checks the CI type-check step makes, in one place, so the local script and
// ci.yml cannot drift apart.
//
// Why each one exists: `tsc -p apps/<service>/tsconfig.json` is a solution file
// with "files": [] and "include": [], so it compiles nothing and exits 0 - a
// green run that saw no code at all. And with no generated Prisma client, tsc
// reports no error on a wrong field or a renamed column, because
// @prisma/client's own permissive types stand in for the generated ones. Both
// look exactly like a clean project, so each has to be asserted rather than
// assumed.

// The services CI does not type-check: none. blog-service, chatting-service and
// logger-service sat here with real errors behind them (1, 7 and 4); the errors
// are fixed and ci.yml's skip list is gone with them, so this list is empty and
// the gate checks every service. Keep it identical to ci.yml: a name added back
// here is a service CI fails on and a local run would not.
const UNCHECKED = [];

// The generated client. A client generated from an older schema still has
// index.d.ts, so the file existing is not enough: every model declared in
// prisma/schema.prisma has to be in the client, because one fixed model name is
// a floor and not a proof. `shopReviws` was the fixed name for a while, and a
// client generated after it but before discountCodeClaims passed the check and
// still failed tsc - the canary proved "not ancient", not "from this schema".
const { readFileSync } = require("node:fs");
const { join } = require("node:path");

const PRISMA_CLIENT = "node_modules/.prisma/client/index.d.ts";
const SCHEMA_FILE = "prisma/schema.prisma";
// Kept as the floor this check used to be, so a reader can see what it replaced.
const SCHEMA_CANARY = "shopReviws";

/** Every model declared in the schema file, in declaration order. */
const schemaModels = (schemaText) =>
  [...String(schemaText ?? "").matchAll(/^\s*model\s+([A-Za-z0-9_]+)\s*\{/gm)].map((match) => match[1]);

/** The models a client does not contain: empty means the client is from this schema. */
const missingModels = (clientText, models) => {
  const text = normalize(clientText);
  return models.filter((model) => !text.includes(model));
};

const readSchemaModels = () => {
  try {
    return schemaModels(readFileSync(join(__dirname, "..", SCHEMA_FILE), "utf8"));
  } catch {
    return [];
  }
};

// The two browser packages no service project compiles: tsconfig.service.json
// leaves packages/ui (React, needs --jsx) and packages/utils/convertToWebP.ts
// (needs the DOM lib) out of every service. CI checks them by their own projects
// in a second step, and so does this gate - a step CI runs and the local script
// skips is the same "local is not CI" defect in a different place.
const BROWSER_PACKAGE_PROJECTS = [
  { name: "packages/ui", config: "packages/ui/tsconfig.json", source: "/packages/ui/logo.tsx" },
  {
    name: "packages/utils",
    config: "packages/utils/tsconfig.browser.json",
    source: "/packages/utils/convertToWebP.ts",
  },
];

// Every assertion CI makes on a --listFiles listing, in the order it makes them.
// The parity test reads these back out of ci.yml and compares, so a check added
// to one side and not the other fails a test instead of passing quietly.
const ASSERTIONS = {
  sourceFiles: "/apps/${name}/src/",
  prismaClient: PRISMA_CLIENT,
  schemaModels: SCHEMA_FILE,
};

const serviceConfigFor = (name) => `apps/${name}/tsconfig.app.json`;

/**
 * The full ordered plan this gate runs, so a test can compare it with the steps
 * in ci.yml rather than with two strings.
 *
 * @param {string[]} services every directory under apps/
 * @returns {{checked: {kind: string, name: string, config: string, source?: string}[], skipped: string[]}}
 */
const planFor = (services) => {
  const backend = services.filter((name) => !name.endsWith("-ui")).sort();
  const uiApps = services.filter((name) => name.endsWith("-ui")).sort();
  return {
    checked: [
      ...backend
        .filter((name) => !UNCHECKED.includes(name))
        .map((name) => ({ kind: "service", name, config: serviceConfigFor(name) })),
      // The UI apps are CI's third type-check step: each from its own
      // tsconfig.json, which is the project `next build` uses. The service loop
      // skips those directories, so a plan without them left the one step CI
      // added unchecked locally - the same "local is not CI" hole one level up
      // that this gate exists to close.
      ...uiApps.map((name) => ({
        kind: "ui-app",
        name,
        config: `apps/${name}/tsconfig.json`,
        source: `/apps/${name}/src/`,
      })),
      ...BROWSER_PACKAGE_PROJECTS.map((project) => ({
        kind: "browser-package",
        name: project.name,
        config: project.config,
        source: project.source,
      })),
    ],
    skipped: backend.filter((name) => UNCHECKED.includes(name)),
  };
};

const normalize = (text) => String(text ?? "").replace(/\\/g, "/");

/**
 * What is wrong with one service's type-check run, as a list of sentences.
 * Empty means the run actually checked this service's source against a client
 * generated from this schema.
 *
 * @param {{name: string, status: number, output: string, clientText?: string | null, models?: string[]}} run
 * @returns {string[]}
 */
const problemsFor = ({ name, status, output, clientText, models: modelsOverride }) => {
  const problems = [];
  const listed = normalize(output);

  if (status !== 0) {
    problems.push(`${name} has type errors`);
    return problems;
  }
  if (!listed.includes(ASSERTIONS.sourceFiles.replace("${name}", name))) {
    problems.push(
      `${name} type-check covered no source files: the config compiled nothing, which is what a solution file does`,
    );
  }
  if (!listed.includes(PRISMA_CLIENT)) {
    problems.push(
      `${name} type-checked without a generated Prisma client, so a wrong field or a renamed column would pass: run npx prisma generate`,
    );
  } else if (clientText !== undefined && clientText !== null) {
    const models = modelsOverride || readSchemaModels();
    const missing = missingModels(clientText, models);
    if (missing.length > 0) {
      problems.push(
        `the Prisma client was not generated from this schema (missing ${missing.length} of ${models.length} models: ${missing
          .slice(0, 3)
          .join(", ")}): run npx prisma generate`,
      );
    }
  }
  return problems;
};

/**
 * The same question for one of the browser packages: did the project compile the
 * file CI asserts on?
 *
 * @param {{name: string, status: number, output: string, source: string}} run
 * @returns {string[]}
 */
const problemsForBrowserPackage = ({ name, status, output, source }) => {
  if (status !== 0) return [`${name} has type errors`];
  if (!normalize(output).includes(source)) {
    return [`${name} type-check covered no files: ${source} was not in the program`];
  }
  return [];
};

module.exports = {
  UNCHECKED,
  PRISMA_CLIENT,
  SCHEMA_FILE,
  SCHEMA_CANARY,
  schemaModels,
  missingModels,
  BROWSER_PACKAGE_PROJECTS,
  ASSERTIONS,
  serviceConfigFor,
  planFor,
  problemsFor,
  problemsForBrowserPackage,
};
