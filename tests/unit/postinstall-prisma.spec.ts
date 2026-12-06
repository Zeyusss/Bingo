// The postinstall runs inside `npm ci`, so anything it does wrong breaks every
// install. Two ways it could:
//
//   1. Dockerfile.service copies package.json and package-lock.json, runs npm ci,
//      and only then copies the source - so at postinstall time there is no
//      prisma/schema.prisma. `prisma generate` exits 1 there, and npm treats a
//      failing postinstall as a failed install: every image build stops.
//   2. A generate that cannot reach the engine download (offline or blocked
//      network) must not fail the install either.
//
// The script is run as a child process against throwaway trees, the way npm runs
// it, rather than imported.
const { spawnSync } = require("node:child_process");
const { mkdtempSync, mkdirSync, writeFileSync, existsSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

const root = join(__dirname, "../..");
const script = join(root, "scripts", "postinstall.js");

const tree = (withSchema: boolean) => {
  const dir = mkdtempSync(join(tmpdir(), "postinstall-"));
  writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "bingo", version: "0.0.0" }));
  if (withSchema) {
    mkdirSync(join(dir, "prisma"));
    writeFileSync(join(dir, "prisma", "schema.prisma"), 'datasource db {\n  provider = "mongodb"\n}\n');
  }
  return dir;
};

// A stand-in for the prisma CLI: exits with the status and message a real one
// would, without needing engines or a network.
const fakePrisma = (dir: string, status: number, message: string) => {
  const path = join(dir, "fake-prisma.js");
  writeFileSync(path, `console.error(${JSON.stringify(message)});\nprocess.exit(${status});\n`);
  return path;
};

const run = (dir: string, prismaBin?: string) =>
  spawnSync(process.execPath, [script], {
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, POSTINSTALL_ROOT: dir, ...(prismaBin ? { PRISMA_GENERATE_BIN: prismaBin } : {}) },
  });

describe("the postinstall", () => {
  it("passes in a tree with only package.json, which is what a Docker build has", () => {
    // The exact shape of Dockerfile.service: package.json and package-lock.json,
    // npm ci, and the source copied afterwards.
    const dir = tree(false);
    expect(existsSync(join(dir, "prisma", "schema.prisma"))).toBe(false);

    const result = run(dir);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("nothing to generate");
  });

  it("generates when the schema is there", () => {
    const dir = tree(true);
    const bin = fakePrisma(dir, 0, "generated");

    const result = run(dir, bin);

    expect(result.status).toBe(0);
    // The stand-in ran, so the real CLI would have too.
    expect(result.stderr).toContain("generated");
    expect(result.stderr).not.toContain("was not generated");
  });

  it("does not fail the install when the engine download is blocked", () => {
    // Offline: prisma exits non-zero trying to fetch its engines. The install has
    // to continue - CI runs its own generate and the typecheck gate asserts the
    // client - so this warns and passes.
    const dir = tree(true);
    const bin = fakePrisma(dir, 1, "Error: request to https://binaries.prisma.sh failed, reason: connect ENETUNREACH");

    const result = run(dir, bin);

    expect(result.status).toBe(0);
    expect(result.stderr).toContain("was not generated");
    expect(result.stderr).toContain("typecheck gate");
  });

  it("does not fail the install when the generate fails for any other reason", () => {
    const dir = tree(true);
    const bin = fakePrisma(dir, 1, "Error: P1012 schema validation failed");

    expect(run(dir, bin).status).toBe(0);
  });
});
