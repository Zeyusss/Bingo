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
