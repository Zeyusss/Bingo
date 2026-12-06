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
  BROWSER_PACKAGE_PROJECTS,
  ASSERTIONS,
  UNCHECKED,
  SCHEMA_CANARY,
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

  it("refuses a client generated from an older schema, which still has index.d.ts", () => {
    const problems = problemsFor({
      name: "order-service",
      status: 0,
      output: cleanOutput("order-service"),
      clientText: "export type ordersWhereInput = { id?: string };",
    });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("not generated from this schema");
  });

  it("reports type errors and nothing else when tsc failed", () => {
    expect(
      problemsFor({
        name: "order-service",
        status: 2,
        output: "apps/order-service/src/x.ts(1,2): error TS2339: Property 'items' does not exist",
        clientText: generatedClient,
      }),
    ).toEqual(["order-service has type errors"]);
  });

  it("holds the browser packages to the file CI asserts on", () => {
    const ui = BROWSER_PACKAGE_PROJECTS.find((p: any) => p.name === "packages/ui");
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
  // The whole type-check job from the per-service loop to the end of the job, not
  // up to the last step we happen to know about: a step added after the browser
  // packages has to be visible here, or it would pass silently. Comments inside
  // the region quote the commands they replaced, so only executable lines parse.
  const regionStart = ci.indexOf('UNCHECKED="');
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

  it("finds both of CI's type-check steps", () => {
    // One templated target in the per-service loop, and the two browser packages.
    expect(templated).toEqual(["$cfg"]);
    expect(ci).toContain('cfg="$dir/tsconfig.app.json"');
    expect(explicit).toEqual(BROWSER_PACKAGE_PROJECTS.map((project: any) => project.config));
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

  it("checks every explicit CI project, which is how the browser step cannot be skipped", () => {
    const plan = planFor(["order-service", "admin-ui", "blog-service"]);
    const planned = plan.checked.map((step: any) => step.config);
    for (const target of explicit) expect(planned).toContain(target);
    // And the per-service loop covers the app config of every service not skipped.
    expect(planned).toContain(serviceConfigFor("order-service"));
    expect(plan.skipped).toEqual(["blog-service"]);
    // A UI app is not a backend service: CI skips those directories too.
    expect(planned).not.toContain(serviceConfigFor("admin-ui"));
  });

  it("makes every assertion CI makes, and no fewer", () => {
    const fromCi = grepTokens.map((token) => token.replace("$name", "${name}"));
    const ours = [
      ASSERTIONS.sourceFiles,
      ASSERTIONS.prismaClient,
      ASSERTIONS.schemaCanary,
      ...BROWSER_PACKAGE_PROJECTS.map((project: any) => project.source),
    ];
    expect([...ours].sort()).toEqual([...fromCi].sort());
  });

  it("skips exactly the services CI skips", () => {
    const match = ci.match(/UNCHECKED="([^"]*)"/);
    expect(match).not.toBeNull();
    const fromCi = (match as RegExpMatchArray)[1].trim().split(/\s+/).filter(Boolean);
    expect([...UNCHECKED].sort()).toEqual(fromCi.sort());
  });

  it("is reachable as one command, and generates the client on install", () => {
    const pkg = JSON.parse(read("package.json"));
    expect(pkg.scripts.typecheck).toBe("node scripts/typecheck.js");
    // Without a generate on install, a fresh tree that skipped @prisma/client's own
    // postinstall leaves tsc with the permissive stub and a green, schema-blind
    // run. It goes through a guard script, because npm ci runs before the source
    // exists in Dockerfile.service and a bare `prisma generate` fails the install
    // there - the guard is pinned in postinstall-prisma.spec.ts.
    expect(pkg.scripts.postinstall).toBe("node scripts/postinstall.js");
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
