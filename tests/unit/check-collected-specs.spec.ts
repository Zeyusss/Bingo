// scripts/check-collected-specs.mjs compares the spec files on disk under a config's own roots
// against the set that config actually collects. Its whole value is the exit code, and an exit code
// is the easiest thing in a file to disarm without anything else noticing - change every
// process.exit(1) to process.exit(0) and the messages still print while nothing is refused. So the
// answers are pinned here, against fixture configs in a temporary directory:
//
//   every spec collected                  exit 0  - and it says how many it compared
//   a spec hidden by the ignore list      exit 1  - the shape a testPathIgnorePatterns entry makes
//   a spec the config does not match      exit 1  - the shape a narrowed testMatch makes
//   a config jest cannot read             exit 2  - a comparison that could not be made is not a pass
//   no config at all                      exit 2  - same reason, said the other way
//
// The last two are why this file exists at all: a checker that answers 0 when it could not compare
// is the failure this repository keeps removing. The first three are the ones a lane would otherwise
// only discover when a suite quietly got smaller.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const CHECK = path.join(__dirname, "..", "..", "scripts", "check-collected-specs.mjs");

const run = (args: string[]) => {
  try {
    const stdout = execFileSync(process.execPath, [CHECK, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { status: 0, output: stdout };
  } catch (error: any) {
    return {
      status: typeof error.status === "number" ? error.status : 1,
      output: `${error.stdout ?? ""}${error.stderr ?? ""}`,
    };
  }
};

// A fixture tree outside tests/, so the unit config never collects the fixtures themselves.
const tree = (files: Record<string, string>, config: Record<string, unknown>) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "collected-specs-"));
  for (const [name, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), body);
  }
  fs.writeFileSync(path.join(dir, "jest.fixture.config.js"), `module.exports = ${JSON.stringify(config, null, 2)};\n`);
  return dir;
};

const withTree = (files: Record<string, string>, config: Record<string, unknown>, body: (configPath: string, dir: string) => void) => {
  const dir = tree(files, config);
  try {
    body(path.join(dir, "jest.fixture.config.js"), dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};

// No rootDir: jest defaults it to the config's own directory, and the token form
// (`rootDir: "<rootDir>"`) is a validation error rather than a no-op.
const base = (extra: Record<string, unknown> = {}) => ({
  roots: ["specs"],
  testMatch: ["**/*.spec.js"],
  testPathIgnorePatterns: ["/node_modules/"],
  ...extra,
});

describe("check-collected-specs", () => {
  it("passes when every spec on disk is collected, and says how many it compared", () => {
    withTree({ "specs/a.spec.js": "it('a', () => {});\n", "specs/deep/b.spec.js": "it('b', () => {});\n" }, base(), (config) => {
      const result = run(["--config", config]);
      expect(result.status).toBe(0);
      expect(result.output).toContain("2 spec file(s) on disk");
      expect(result.output).toContain("2 collected, 0 not collected");
      expect(result.output).toContain("every spec on disk is collected");
    });
  });

  it("fails when the config's ignore list hides a spec, and names the file", () => {
    withTree(
      { "specs/a.spec.js": "it('a', () => {});\n", "specs/hidden/b.spec.js": "it('b', () => {});\n" },
      base({ testPathIgnorePatterns: ["/node_modules/", "/specs/hidden/"] }),
      (config) => {
        const result = run(["--config", config]);
        expect(result.status).toBe(1);
        expect(result.output).toContain("NOT COLLECTED specs/hidden/b.spec.js");
        expect(result.output).toContain("1 not collected");
      }
    );
  });

  it("fails when the config's testMatch does not match a spec that is on disk", () => {
    withTree({ "specs/a.spec.js": "it('a', () => {});\n", "specs/b.spec.ts": "it('b', () => {});\n" }, base(), (config) => {
      const result = run(["--config", config]);
      expect(result.status).toBe(1);
      expect(result.output).toContain("NOT COLLECTED specs/b.spec.ts");
    });
  });

  it("exits 2 when a config cannot be read, rather than passing a comparison it never made", () => {
    const result = run(["--config", path.join(os.tmpdir(), "no-such-config-", "jest.config.js")]);
    expect(result.status).toBe(2);
    expect(result.output).toContain("could not be compared");
  });

  it("exits 2 when a root does not resolve, rather than comparing the roots it could read", () => {
    withTree({ "specs/a.spec.js": "it('a', () => {});\n" }, base({ roots: ["specs", "gone"] }), (config) => {
      const result = run(["--config", config]);
      // jest validates roots itself and refuses the config, so this arrives as an unreadable config
      // rather than through this script's own root check - either way it is 2, never a quiet pass.
      expect(result.status).toBe(2);
      expect(result.output).toMatch(/could not be compared|not directories/);
    });
  });

  it("compares the repository's own unit and integration configs and finds them collected", () => {
    const result = run([]);
    expect(result.status).toBe(0);
    expect(result.output).toContain("jest.unit.config.js");
    expect(result.output).toContain("jest.integration.config.js");
  });
});
