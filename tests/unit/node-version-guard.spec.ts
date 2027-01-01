// The unit suite refuses to run on a Node the repository does not target.
//
// The justification is evidence, not breakage: CI pins Node from .nvmrc and runs
// the suite on it, so a green local run on a different Node is weaker than it
// looks. The guard therefore says only what it knows - the pinned version, the
// running one, and the command that installs the pinned one.
const {
  mismatch,
  allowanceFor,
  refusalForThisNode,
  readRequirement,
  parseVersion,
  JEST_ESM_MIN,
} = require("../../scripts/check-node-version.js");
const { refuseIfUnsupported } = require("../../scripts/jest-node-floor.js");
const fs = require("fs");
const { execFileSync } = require("child_process");
const path = require("path");

const ROOT = path.join(__dirname, "../..");

/** The warning a run prints when the environment carries a usable reason, as lines. */
const withAllowanceCalls = (reason: string, actual: string): string[] => {
  process.env.ALLOW_UNSUPPORTED_NODE = reason;
  const printed: string[] = [];
  const error = jest.spyOn(console, "log").mockImplementation((line: unknown) => {
    printed.push(String(line));
  });
  try {
    expect(refusalForThisNode(actual)).toBeNull();
  } finally {
    error.mockRestore();
    // `delete`, not an assignment: assigning `undefined` writes the string "undefined" into the
    // environment, which the guard would then read as a value rather than as no value at all.
    delete process.env.ALLOW_UNSUPPORTED_NODE;
  }
  return printed;
};

const withAllowance = (reason: string, actual: string): string => withAllowanceCalls(reason, actual).join("\n");

// No case may inherit the escape from the shell. A case that needs it sets it inside itself and
// deletes it in its own `finally`; a case that does not must not be able to see one, because a
// pass that depends on what ran before it is not a pass.
//
// File scope, not inside a `describe`: there are two blocks in this file, and a clear that covers
// only the first is a clear the second one silently does without. That is what the second block did
// once the escape was exported - `ALLOW_UNSUPPORTED_NODE` left in the shell stood the guard aside
// inside the hook too, so the case asserting a refusal got no throw at all, and the file passed on
// exactly the box the escape exists for.
beforeEach(() => {
  delete process.env.ALLOW_UNSUPPORTED_NODE;
});

describe("the Node version guard", () => {
  it("reads the version the repository targets from .nvmrc", () => {
    // Major only, today: the file pins no minor.
    expect(readRequirement()).toEqual({ major: 24, minor: null });
  });

  it("says nothing on a runtime that matches the pinned major", () => {
    expect(mismatch({ required: { major: 24, minor: null }, actual: "24.22.3" })).toBeNull();
    expect(mismatch({ required: { major: 24, minor: null }, actual: "24.9.0" })).toBeNull();
  });

  it("refuses a runtime below the ES-module floor of the pinned major", () => {
    const message = mismatch({ required: { major: 24, minor: null }, actual: "24.8.0" });
    expect(message).toContain("you are running Node 24.8.0");
    expect(message).toContain(`${JEST_ESM_MIN.major}.${JEST_ESM_MIN.minor} is the floor`);
  });

  it("compares a minor when .nvmrc names one", () => {
    expect(parseVersion("v24.9")).toEqual({ major: 24, minor: 9 });
    expect(mismatch({ required: { major: 24, minor: 9 }, actual: "24.8.0" })).not.toBeNull();
    expect(mismatch({ required: { major: 24, minor: 9 }, actual: "24.9.1" })).toBeNull();
  });

  it("names both versions and the fix when the major is wrong", () => {
    const message = mismatch({ required: { major: 24, minor: null }, actual: "22.23.5" });
    expect(message).toContain("targets Node 24");
    expect(message).toContain("you are running Node 22.23.5");
    expect(message).toContain("nvm install 24");
  });

  it("does not claim the suite will fail, only that the run is weaker evidence", () => {
    // The refusal is about evidence, and the one way past it says the same thing out loud: neither
    // sentence claims a spec will fail on the wrong Node, because on this box it does not.
    const refusal = mismatch({ required: { major: 24, minor: null }, actual: "22.23.5" });
    expect(refusal).not.toMatch(/will fail/i);
    expect(refusal).toContain("weaker evidence");

    const warning = withAllowance("the box has no nvm", "22.23.5");
    expect(warning).not.toMatch(/will fail/i);
    expect(warning).toContain("not evidence about the pinned runtime");
  });

  it("treats a newer major as a mismatch rather than assuming forward compatibility", () => {
    expect(mismatch({ required: { major: 24, minor: null }, actual: "26.1.0" })).toContain(
      "you are running Node 26.1.0",
    );
  });

  it("does not consult the escape on a runtime that matches", () => {
    // The allowance used to be read before the mismatch, so a bare value refused a run that was on
    // the pinned Node, and a usable reason printed "not evidence about the pinned runtime" about a
    // run that was exactly that evidence. Both are false statements about a run that was fine.
    for (const value of ["1", "on", "no nvm on this box"]) {
      process.env.ALLOW_UNSUPPORTED_NODE = value;
      const error = jest.spyOn(console, "log").mockImplementation(() => undefined);
      let refusal: string | null;
      let printed = 0;
      try {
        refusal = refusalForThisNode("24.11.1");
        printed = error.mock.calls.length;
      } finally {
        error.mockRestore();
        delete process.env.ALLOW_UNSUPPORTED_NODE;
      }
      expect({ value, refusal, printed }).toEqual({ value, refusal: null, printed: 0 });
    }
  });

  it("refuses a value that means 'on' rather than saying why", () => {
    // The override used to be a bare flag: `=1` returned null before anything was compared and
    // printed nothing at all, so a wrong major passed in silence. A value that only means "on" is
    // now refused by name, and the refusal shows the shape it wants.
    for (const value of ["1", "true", "yes", "on", "off", "override", "0"]) {
      const refusal = allowanceFor(value)?.refusal ?? "";
      expect({ value, named: refusal.includes(JSON.stringify(value)) }).toEqual({ value, named: true });
      expect(refusal).toContain("not a reason a reader can check");
    }
  });

  it("refuses a value too short to be a reason", () => {
    for (const value of ["", "  ", "nvm", "box"]) {
      expect({ value, refused: Boolean(allowanceFor(value)?.refusal) }).toEqual({ value, refused: true });
    }
    expect(allowanceFor("no nvm on this box")).toEqual({ reason: "no nvm on this box" });
    expect(allowanceFor(undefined)).toBeNull();
  });

  it("stands aside on a reason, and says so on the run", () => {
    // The shape of the escape: allowed, and loud. The warning names the Node found, the Node the
    // repository pins and the reason, so a reader of a log cannot mistake this for a run on the
    // pinned runtime. It starts a line of its own, because jest prints mid-line and a workflow
    // command is only read as one at the start of a line.
    const printed = withAllowanceCalls("no nvm on this box", "22.24.0");
    expect(printed.length).toBe(1);
    const warning = printed[0];
    expect(warning.startsWith("\n::warning::")).toBe(true);
    expect(warning).toContain("Node 22.24.0");
    expect(warning).toContain("targets Node 24");
    expect(warning).toContain("no nvm on this box");
    expect(warning).toContain("not evidence about the pinned runtime");
    // The token `tools/run-main-gates.mjs` reads to count the override, and the variable it names: the
    // guard and the tool agree on one phrase rather than the tool matching a sentence it hopes is stable.
    expect(warning).toContain("ALLOW_UNSUPPORTED_NODE overrode the runtime");
  });

  it("prints that warning once for the same runtime and reason", () => {
    // Memoised per worker: a jest run shows one per worker, not one per spec. Two identical calls in
    // one process are one line, and a different reason is a second one.
    process.env.ALLOW_UNSUPPORTED_NODE = "no nvm on this box";
    const error = jest.spyOn(console, "log").mockImplementation(() => undefined);
    let first = 0;
    let second = 0;
    try {
      // A runtime the earlier cases did not print for, so the count is about this pair and not
      // about what ran before it in the same process.
      refusalForThisNode("22.25.0");
      first = error.mock.calls.length;
      refusalForThisNode("22.25.0");
      second = error.mock.calls.length;
    } finally {
      error.mockRestore();
      delete process.env.ALLOW_UNSUPPORTED_NODE;
    }
    expect({ first, second }).toEqual({ first: 1, second: 1 });
  });
});

// The same floor, enforced in the jest process rather than only in the npm wrapper.
// `npx jest` used to bypass the guard entirely, so a spec run by hand on the wrong Node
// reported green with nothing saying so.
describe("the jest hook that enforces it", () => {
  it("refuses a Node below the floor, naming the one it found and the one it needs", () => {
    expect(() => refuseIfUnsupported("22.24.0")).toThrow(/targets Node 24/);
    expect(() => refuseIfUnsupported("22.24.0")).toThrow(/you are running Node 22\.24\.0/);
    expect(() => refuseIfUnsupported("24.8.0")).toThrow(/24\.9 is the floor/);
  });

  it("stands aside on a Node the repository targets", () => {
    expect(() => refuseIfUnsupported("24.11.1")).not.toThrow();
    expect(() => refuseIfUnsupported("24.9.0")).not.toThrow();
  });

  it("takes the floor from the script rather than repeating it", () => {
    // One source of truth, or two floors that drift: the hook must not carry a version
    // of its own. It requires the script and calls it, and this asserts the file holds no
    // version literal at all.
    const hook = fs.readFileSync(path.join(ROOT, "scripts/jest-node-floor.js"), "utf8");

    expect(hook).toContain('require("./check-node-version")');
    expect(hook).not.toMatch(/\d+\.\d+/);
  });

  it("refuses a run of the project that carries its own jest config", () => {
    // apps/auth-service is the one project with its own config and its own transform, so the
    // check above never reaches a spec written there. The refusal is proved rather than read:
    // a child process fakes the runtime, loads that config, and must die with the floor's own
    // sentence before anything is collected.
    const config = path.join(ROOT, "apps/auth-service/jest.config.cts");
    const faked = [
      'Object.defineProperty(process.versions, "node", { value: "22.24.0", configurable: true });',
      `require(${JSON.stringify(config)});`,
    ].join("\n");

    // Cleared for the child on purpose: an inherited reason would stand the guard aside and leave
    // this assertion with nothing to see, which is a green that depends on the shell rather than on
    // the config.
    const env = { ...process.env };
    delete env.ALLOW_UNSUPPORTED_NODE;
    let stderr = "";
    try {
      execFileSync(process.execPath, ["-e", faked], { encoding: "utf8", stdio: "pipe", env, cwd: ROOT });
    } catch (error: any) {
      stderr = String(error?.stderr ?? "");
    }
    expect(stderr).toContain("targets Node 24");
    expect(stderr).toContain("you are running Node 22.24.0");

    // And it is the floor's own sentence, not a copy of it: the config names the script and
    // carries no version literal of its own.
    const source = fs.readFileSync(config, "utf8");
    expect(source).toMatch(/require\(['"]\.\.\/\.\.\/scripts\/jest-node-floor['"]\)/);
    expect(source).toContain("refuseIfUnsupported()");
    expect(source).not.toMatch(/24\.9|major:\s*\d/);
  });

  it("is wired into the transform every spec passes through", () => {
    // The check lives in scripts/jest-syntactic-transform.js, the one place a spec reaches
    // in both the unit and the integration suite. A transform that stopped calling it would
    // run specs on any Node again, and nothing else in the tree would notice. The nx per-app
    // path is covered separately below: apps/auth-service carries its own config and its own
    // @swc/jest transform, so neither of these two files is on its way to a spec.
    const transform = fs.readFileSync(path.join(ROOT, "scripts/jest-syntactic-transform.js"), "utf8");
    const unit = require("../../jest.unit.config.js");
    const integration = require("../../jest.integration.config.js");

    expect(transform).toContain('require("./jest-node-floor")');
    expect(transform).toContain("refuseIfUnsupported()");
    expect(JSON.stringify(unit.transform)).toContain("jest-syntactic-transform");
    expect(JSON.stringify(integration.transform)).toContain("jest-syntactic-transform");
  });
});
