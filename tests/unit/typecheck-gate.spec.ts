// The local type-check gate has to answer the same question CI does, or a clean
// local run means nothing. Three ways it can look green while checking nothing:
// `tsc -p apps/<service>/tsconfig.json` is a solution file with no files; with no
// generated Prisma client tsc reports no error at all, because @prisma/client's
// own permissive types stand in; and a step CI runs that the local script does
// not run at all (the browser packages) is the same hole one level up.
//
// The checks and the plan live in scripts/typecheck-lib.js so this spec can drive
// them and compare them with ci.yml directly.
const {
  problemsFor,
  problemsForBrowserPackage,
  planFor,
  serviceConfigFor,
  PACKAGE_PROJECTS,
  ASSERTIONS,
  UNCHECKED,
  SCHEMA_CANARY,
  PRISMA_CLIENT,
  clientPrecondition,
} = require("../../scripts/typecheck-lib.js");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");

const root = join(__dirname, "../..");
const read = (file: string) => readFileSync(join(root, file), "utf8");
const ci = read(".github/workflows/ci.yml");

const cleanOutput = (name: string) =>
  [
    "/home/runner/work/Bingo/apps/shared/types.ts",
    `/home/runner/work/Bingo/apps/${name}/src/main.ts`,
    "/home/runner/work/Bingo/node_modules/.prisma/client/index.d.ts",
  ].join("\n");

const generatedClient = `export type ordersWhereInput = { id?: string };\nmodel ${SCHEMA_CANARY}`;

describe("the type-check gate's checks", () => {
  it("passes a run that listed this service's source and a client from this schema", () => {
    expect(
      problemsFor({ name: "order-service", status: 0, output: cleanOutput("order-service"), clientText: generatedClient }),
    ).toEqual([]);
  });

  it("refuses a config that compiled nothing, which is what the solution file does", () => {
    // `tsc -p apps/order-service/tsconfig.json --noEmit --listFiles` exits 0 and
    // lists nothing at all: measured, and the reason the CI step asserts on the
    // file list.
    expect(problemsFor({ name: "order-service", status: 0, output: "", clientText: null })).toEqual([
      expect.stringContaining("covered no source files"),
      expect.stringContaining("without a generated Prisma client"),
    ]);
  });

  it("refuses a run that saw another service's sources but not its own", () => {
    const problems = problemsFor({
      name: "order-service",
      status: 0,
      output: cleanOutput("admin-service"),
      clientText: generatedClient,
    });
    expect(problems[0]).toContain("covered no source files");
  });

  it("refuses a run with no generated Prisma client, where a wrong field passes", () => {
    const problems = problemsFor({
      name: "order-service",
      status: 0,
      output: "/home/runner/work/Bingo/apps/order-service/src/main.ts",
      clientText: null,
    });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("without a generated Prisma client");
    expect(problems[0]).toContain("npx prisma generate");
  });

  it("does not carry the client's age itself: that is the precondition's question", () => {
    // It used to, and only for projects that compiled clean - so the population where a stale
    // client is the reason a project failed never heard the sentence. The refusal is asked once,
    // before anything is compiled, and a per-project note that can only print for the clean ones
    // is a second voice for one fact.
    expect(
      problemsFor({ name: "order-service", status: 0, output: cleanOutput("order-service") }),
    ).toEqual([]);
  });

  it("reports type errors and nothing else when tsc failed", () => {
    expect(
      problemsFor({
        name: "order-service",
        status: 2,
        output: "apps/order-service/src/x.ts(1,2): error TS2339: Property 'items' does not exist",
      }),
    ).toEqual(["order-service has type errors"]);
  });

  it("holds the browser packages to the file CI asserts on", () => {
    const ui = PACKAGE_PROJECTS.find((p: any) => p.name === "packages/ui");
    expect(problemsForBrowserPackage({ ...ui, status: 0, output: "/work/packages/ui/logo.tsx" })).toEqual([]);
    expect(
      problemsForBrowserPackage({ ...ui, status: 0, output: "/work/packages/ui/index.ts" })[0],
    ).toContain("covered no files");
    expect(problemsForBrowserPackage({ ...ui, status: 1, output: "" })).toEqual(["packages/ui has type errors"]);
  });
});

describe("the local gate and CI run the same steps", () => {
  // Read the steps out of ci.yml rather than out of a summary of ci.yml: a step
  // added to CI and not to the script has to fail here, not pass quietly.
  // The whole type-check job from its first type-check step to the end of the job,
  // not up to the last step we happen to know about: a step added after the browser
  // packages has to be visible here, or it would pass silently. Comments inside the
  // region quote the commands they replaced, so only executable lines parse.
  //
  // The anchor is the step name, not the UNCHECKED line it used to be: that line
  // was deleted along with the skip list, and indexOf then returned -1, so the
  // region was the last character of the file and every list below compared empty
  // against empty while the assertions still "passed" their shape.
  const regionStart = ci.indexOf("- name: Type-check the services");
  const jobEnd = ci.slice(regionStart).search(/\n {2}[a-z-]+:/);
  const region = ci.slice(regionStart, jobEnd === -1 ? undefined : regionStart + jobEnd);
  const ciCode = region
    .split("\n")
    .filter((line: string) => !line.trim().startsWith("#"))
    .join("\n");
  // Single or double quoted: a grep written either way is an assertion CI makes.
  const grepTokens = [...ciCode.matchAll(/grep -q\s+["']([^"']+)["']/g)].map((m) => m[1]);
  // Each tsc invocation with the flags on its own line, so the flags are compared
  // and not only the target: dropping --noEmit or --listFiles has to fail here.
  const tscCalls = [...ciCode.matchAll(/tsc -p\s+"?([^"\s]+)"?([^\n]*)/g)].map((m) => ({
    target: m[1],
    flags: m[2] ?? "",
  }));
  const tscTargets = tscCalls.map((call) => call.target);
  const templated = tscTargets.filter((target) => target.startsWith("$"));
  const explicit = tscTargets.filter((target) => !target.startsWith("$"));

  it("anchors on a step that is in ci.yml, and reads a real region of it", () => {
    expect(regionStart).toBeGreaterThan(-1);
    // A region of one character is what a missing anchor produced, and it made
    // every comparison below vacuously true.
    expect(region.length).toBeGreaterThan(500);
  });

  it("finds every type-check step CI runs", () => {
    // Two templated targets, because CI has two loops: the services from
    // tsconfig.app.json and the UI apps from tsconfig.json. Plus the two browser
    // packages, which are named outright.
    expect(templated).toEqual(["$cfg", "$cfg"]);
    expect(ci).toContain('cfg="$dir/tsconfig.app.json"');
    expect(ci).toContain('cfg="$dir/tsconfig.json"');
    expect(explicit).toEqual(PACKAGE_PROJECTS.map((project: any) => project.config));
  });

  it("compares the flags, not only the targets", () => {
    expect(tscCalls.length).toBeGreaterThan(0);
    // Every CI invocation lists the program, which is what the assertions read.
    for (const call of tscCalls) {
      expect(call.flags).toContain("--listFiles");
    }
    // CI passes --noEmit on the service loop. The browser-package step does not,
    // and the script passes it there too: without it tsc writes its output next
    // to the sources during a local check. Stricter is the safe direction, so the
    // comparison is: every flag CI passes, the script passes.
    const script = read("scripts/typecheck.js");
    expect(script).toContain('"--noEmit"');
    expect(script).toContain('"--listFiles"');
    expect(tscCalls.some((call) => call.flags.includes("--noEmit"))).toBe(true);
  });

  it("checks every project CI checks, explicit and templated", () => {
    const plan = planFor(["order-service", "admin-ui", "blog-service"]);
    const planned = plan.checked.map((step: any) => step.config);
    for (const target of explicit) expect(planned).toContain(target);
    // And the per-service loop covers the app config of every service.
    expect(planned).toContain(serviceConfigFor("order-service"));
    expect(planned).toContain(serviceConfigFor("blog-service"));
    // The UI apps are CI's own step, from each app's tsconfig.json. The service
    // loop skips those directories, so a plan without this line leaves the third
    // step unchecked locally while CI checks it.
    expect(planned).toContain("apps/admin-ui/tsconfig.json");
    expect(plan.skipped).toEqual([]);
    // A UI app is not a backend service, so it is not checked from tsconfig.app.json.
    expect(planned).not.toContain(serviceConfigFor("admin-ui"));
  });

  it("makes every assertion CI makes, and no fewer", () => {
    const tokens = grepTokens.map((token) => token.replace("$name", "${name}"));
    // The source-files assertion is made in both loops, so the set is what must
    // match; the number of times CI makes it is asserted separately below.
    const fromCi = [...new Set(tokens)];
    const ours = [
      ASSERTIONS.sourceFiles,
      ASSERTIONS.prismaClient,
      ASSERTIONS.schemaCanary,
      ...PACKAGE_PROJECTS.map((project: any) => project.source),
    ];
    expect([...ours].sort()).toEqual([...fromCi].sort());
    // Both loops assert it. Dropping the grep from the UI step would take that
    // step's only check away while the set above still matched.
    expect(tokens.filter((token) => token === ASSERTIONS.sourceFiles)).toHaveLength(2);
  });

  it("skips no service, because CI's type-check job skips none", () => {
    // The skip list is gone from ci.yml and this list is empty to match. Both
    // sides are asserted, so a skip reintroduced on either one fails here rather
    // than letting a service go unchecked on one side only.
    expect(UNCHECKED).toEqual([]);
    expect(ciCode).not.toMatch(/UNCHECKED/);
    // The loops' only `continue` is the *-ui guard, which is a directory kind,
    // not a service being skipped.
    expect(
      ciCode
        .split("\n")
        .map((line: string) => line.trim())
        .filter((line: string) => /\bcontinue\b/.test(line)),
    ).toEqual(['case "$dir" in *-ui) continue ;; esac']);
  });

  it("is reachable as one command, and generates the client on install", () => {
    const pkg = JSON.parse(read("package.json"));
    expect(pkg.scripts.typecheck).toBe("node scripts/typecheck.js");
    // Without a generate on install, a fresh tree that skipped @prisma/client's own
    // postinstall leaves tsc with the permissive stub and a green, schema-blind
    // run. It goes through a guard script, because npm ci runs before the source
    // exists in Dockerfile.service and a bare `prisma generate` fails the install
    // there - the guard is pinned in postinstall-prisma.spec.ts.
    // The pre-push spec check installs from the same postinstall, because npm runs it once
    // per install and a hook that is only documented is a hook nobody has. Exact equality
    // is kept so the next thing appended here has to be named rather than slipped in.
    expect(pkg.scripts.postinstall).toBe(
      "node scripts/postinstall.js && node scripts/install-pre-push.mjs",
    );
    expect(read("scripts/postinstall.js")).toContain('"generate"');
  });

  it("runs the compiler through this Node, not through a shell shim", () => {
    const script = read("scripts/typecheck.js");
    // npx does not exist on Windows, and its failure used to be caught as a
    // non-zero tsc, which reported every service as having type errors.
    expect(script).not.toContain('execFileSync("npx"');
    expect(script).toContain("process.execPath");
    expect(script).toContain('require.resolve("typescript/package.json")');
  });
});

// The precondition, which is a different question from `problemsFor`: that one asks what is wrong
// with a run, this one asks whether a run can say anything at all. On a clean clone with no
// generated client, `problemsFor` reports fifteen failing projects - each of them about
// @prisma/client's own types rather than the code - and a reader cannot tell that red apart from a
// compile error, so the gate refuses before it compiles anything.
describe("the client precondition", () => {
  it("refuses when there is no generated client, and names the missing step", () => {
    for (const clientText of [null, undefined]) {
      const verdict = clientPrecondition({ clientText });
      expect(verdict.refuse).toBe(true);
      // The sentence has to be actionable on its own: the file, the command, and the fact that no
      // verdicts were produced, because "0 projects failed" and "no projects ran" look alike.
      expect(verdict.message).toContain(PRISMA_CLIENT);
      expect(verdict.message).toContain("npx prisma generate");
      expect(verdict.message).toContain("No project verdicts");
    }
  });

  it("refuses a client generated from an older schema, which still has index.d.ts", () => {
    // A stale client exists, so the missing-file arm passes it - and every project that fails
    // because of its age reports "has type errors", which is a sentence about the code. The age
    // is asked here for that reason, not per project after a failure.
    const verdict = clientPrecondition({ clientText: "export type ordersWhereInput = { id?: string };" });
    expect(verdict.refuse).toBe(true);
    expect(verdict.message).toContain(SCHEMA_CANARY);
    expect(verdict.message).toContain("npx prisma generate");
    expect(verdict.message).toContain("No project verdicts");
  });

  it("passes a client generated from this schema", () => {
    expect(clientPrecondition({ clientText: generatedClient }).refuse).toBe(false);
  });

  it("refuses a stale client even when the projects it would compile also have type errors", () => {
    // The case the gate could not produce before this cut. Measured in the row: a client older
    // than `chargeback_disputes` reported 13 errors in files the tree had not touched, and every
    // one of those projects reported "has type errors" - a verdict about the code - because the
    // client was looked at after that return.
    const stale = "export type ordersWhereInput = { id?: string };";
    const projectWithErrors = problemsFor({
      name: "order-service",
      status: 2,
      output:
        "apps/order-service/src/x.ts(1,2): error TS2339: Property 'chargeback_disputes' does not exist",
    });
    expect(projectWithErrors).toEqual(["order-service has type errors"]);

    // So the refusal is answered before any project is compiled, and it names the client.
    const verdict = clientPrecondition({ clientText: stale });
    expect(verdict.refuse).toBe(true);
    expect(verdict.message).toContain("not generated from this schema");
  });

  it("is asked before the first project is compiled, not after one fails", () => {
    // The order is the point: a gate that printed fifteen verdicts and then explained them would
    // still have taught the lane that the red is noise.
    const script = read("scripts/typecheck.js");
    const ask = script.indexOf("clientPrecondition({ clientText })");
    const firstCompile = script.indexOf("runTsc(step.config)");
    expect(ask).toBeGreaterThan(-1);
    expect(firstCompile).toBeGreaterThan(-1);
    expect(ask).toBeLessThan(firstCompile);
  });
});
