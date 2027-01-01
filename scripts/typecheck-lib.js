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
//
// The trap is easy to walk into by hand, so it is measured here: on
// apps/order-service, `npx tsc -p apps/order-service --noEmit` - the directory,
// so tsconfig.json - answers in 627 ms with no output and exit 0 and lists no
// file, while `-p apps/order-service/tsconfig.app.json --listFiles` takes 18 s
// and lists 834 files. A person typing the directory name gets a green in under
// a second that checked nothing. The project is apps/<service>/tsconfig.app.json;
// a -ui app is the other way round, and its own tsconfig.json is what next build
// uses.

// The services CI does not type-check: none. blog-service, chatting-service and
// logger-service sat here with real errors behind them (1, 7 and 4); the errors
// are fixed and ci.yml's skip list is gone with them, so this list is empty and
// the gate checks every service. Keep it identical to ci.yml: a name added back
// here is a service CI fails on and a local run would not.
const UNCHECKED = [];

// The generated client, and a model name that only exists in a client built from
// this schema. A client generated from an older schema still has index.d.ts, so
// the file existing is not enough; the canary catches a client old enough to
// predate that model. Rename the model and this moves with it.
const PRISMA_CLIENT = "node_modules/.prisma/client/index.d.ts";
const SCHEMA_CANARY = "shopReviws";

// The packages no service project compiles. tsconfig.service.json leaves
// packages/ui (React, needs --jsx) and packages/utils/convertToWebP.ts (needs the
// DOM lib) out of every service, and it never included packages/libs at all, so
// every shared library was unmeasured until a cut put a new file there and this
// gate refused to call an unmapped path clean. CI checks them by their own
// projects in a second step, and so does this gate - a step CI runs and the local
// script skips is the same "local is not CI" defect in a different place.
const PACKAGE_PROJECTS = [
  { name: "packages/ui", config: "packages/ui/tsconfig.json", source: "/packages/ui/logo.tsx" },
  {
    name: "packages/utils",
    config: "packages/utils/tsconfig.browser.json",
    source: "/packages/utils/convertToWebP.ts",
  },
  {
    name: "packages/libs",
    config: "packages/libs/tsconfig.json",
    source: "/packages/libs/message-read.ts",
  },
  // The .mjs files under scripts/ that checkJs covers. CI runs it as its own step, so the local
  // gate has to run it too: a step CI runs and this plan does not is the hole the parity spec
  // exists for. The source path is the same assertion as the three above - a project that compiles
  // no file exits 0 and looks clean.
  {
    name: "scripts/checkjs",
    config: "tsconfig.checkjs.json",
    source: "/scripts/checkjs-coverage.mjs",
  },
];

// Every assertion CI makes on a --listFiles listing, in the order it makes them.
// The parity test reads these back out of ci.yml and compares, so a check added
// to one side and not the other fails a test instead of passing quietly.
const ASSERTIONS = {
  sourceFiles: "/apps/${name}/src/",
  prismaClient: PRISMA_CLIENT,
  schemaCanary: SCHEMA_CANARY,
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
        // The source path is the assertion, not decoration: a service config that compiles no
        // file exits 0 and looks clean, and `-p apps/<service>` does exactly that. ci.yml asserts
        // this same path on every service step; carrying it here lets the local scripts assert it
        // from the one list rather than each keeping its own copy.
        .map((name) => ({ kind: "service", name, config: serviceConfigFor(name), source: `/apps/${name}/src/` })),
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
      ...PACKAGE_PROJECTS.map((project) => ({
        kind: "package-project",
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
 * @param {{name: string, status: number, output: string}} run
 * @returns {string[]}
 */
const problemsFor = ({ name, status, output }) => {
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
  }
  return problems;
};

/**
 * Whether the run can answer anything at all, asked before the first project is compiled.
 *
 * Two states make every verdict below a statement about something other than the code:
 *
 *   no client     every project reports the client's own absence as a compile error -
 *                 `Module '"@prisma/client"' has no exported member 'PrismaClient'` - against
 *                 files nobody touched.
 *   stale client  the file is there and generated from an older schema, so a project that uses a
 *                 field or a model the schema has since added reports `error TS2339` on a column
 *                 that exists. Measured in the row behind this check: a client older than
 *                 `chargeback_disputes` reported 13 errors in `orders.ts` and `reconciliation.ts`
 *                 on a tree touching neither.
 *
 * The second one used to be asked inside `problemsFor`, after its `status !== 0` return - so a
 * project that failed because the client was old reported "has type errors" and the client
 * sentence was never printed. The note printed only for projects that compiled clean with a
 * client from another schema: the population where the age is the reason was exactly the
 * population that could not hear it. Asking both here is one sentence for every project instead
 * of one note for the few that happened to pass.
 *
 * No project verdicts at all is a smaller lie than fifteen, so the run refuses before compiling
 * anything and says why.
 *
 * @param {{clientText?: string | null}} input the generated client's text, or null when absent
 * @returns {{refuse: boolean, message: string}}
 */
const clientPrecondition = ({ clientText }) => {
  if (clientText === null || clientText === undefined) {
    return {
      refuse: true,
      message:
        `refusing to type-check: ${PRISMA_CLIENT} is missing, so every project would report the client's own absence as a compile error instead of anything about the code. ` +
        `Run \`npx prisma generate\` (offline, under a second) and run this again. No project verdicts were produced.`,
    };
  }
  if (!normalize(clientText).includes(SCHEMA_CANARY)) {
    return {
      refuse: true,
      message:
        `refusing to type-check: ${PRISMA_CLIENT} was not generated from this schema (no \`${SCHEMA_CANARY}\` model in it), so a project using a field this schema added would report it as a compile error in code nobody touched. ` +
        `Run \`npx prisma generate\` (offline, under a second) and run this again. No project verdicts were produced.`,
    };
  }
  return { refuse: false, message: "" };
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
  SCHEMA_CANARY,
  PACKAGE_PROJECTS,
  ASSERTIONS,
  serviceConfigFor,
  planFor,
  problemsFor,
  problemsForBrowserPackage,
  clientPrecondition,
};
