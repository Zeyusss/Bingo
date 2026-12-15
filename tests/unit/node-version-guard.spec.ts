// The unit suite refuses to run on a Node the repository does not target.
//
// The justification is evidence, not breakage: CI pins Node from .nvmrc and runs
// the suite on it, so a green local run on a different Node is weaker than it
// looks. The guard therefore says only what it knows - the pinned version, the
// running one, and the command that installs the pinned one.
const {
  mismatch,
  readRequirement,
  parseVersion,
  JEST_ESM_MIN,
} = require("../../scripts/check-node-version.js");
const { refuseIfUnsupported } = require("../../scripts/jest-node-floor.js");
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "../..");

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

  it("does not claim the suite will fail, because on this box it does not", () => {
    const message = mismatch({ required: { major: 24, minor: null }, actual: "22.23.5" });
    expect(message).not.toMatch(/will fail/i);
    expect(message).toContain("weaker evidence");
  });

  it("treats a newer major as a mismatch rather than assuming forward compatibility", () => {
    expect(mismatch({ required: { major: 24, minor: null }, actual: "26.1.0" })).toContain(
      "you are running Node 26.1.0",
    );
  });

  it("stands aside when the override is set", () => {
    expect(
      mismatch({ required: { major: 24, minor: null }, actual: "26.1.0", allowOverride: true }),
    ).toBeNull();
  });
});

// The same floor, enforced in the jest process rather than only in the npm wrapper.
// `npx jest` used to bypass the guard entirely, so a spec run by hand on the wrong Node
// reported green with nothing saying so.
describe("the jest hook that enforces it", () => {
  const saved = process.env.ALLOW_UNSUPPORTED_NODE;
  beforeEach(() => {
    delete process.env.ALLOW_UNSUPPORTED_NODE;
  });
  afterAll(() => {
    if (saved === undefined) delete process.env.ALLOW_UNSUPPORTED_NODE;
    else process.env.ALLOW_UNSUPPORTED_NODE = saved;
  });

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

  it("is wired into the transform every spec passes through", () => {
    // The check lives in scripts/jest-syntactic-transform.js, the one place a spec reaches
    // in both the unit and the integration suite. A transform that stopped calling it would
    // run specs on any Node again, and nothing else in the tree would notice. The nx
    // per-app path (apps/auth-service, @swc/jest) is not covered - it has no specs today,
    // and that gap is a queue row rather than a silent assumption.
    const transform = fs.readFileSync(path.join(ROOT, "scripts/jest-syntactic-transform.js"), "utf8");
    const unit = require("../../jest.unit.config.js");
    const integration = require("../../jest.integration.config.js");

    expect(transform).toContain('require("./jest-node-floor")');
    expect(transform).toContain("refuseIfUnsupported()");
    expect(JSON.stringify(unit.transform)).toContain("jest-syntactic-transform");
    expect(JSON.stringify(integration.transform)).toContain("jest-syntactic-transform");
  });
});
