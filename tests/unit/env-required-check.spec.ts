// The env-variable reader is proved by fixtures, not by the repo it reads.
//
// Each tree under fixtures/env-required is a shape the check has to get right:
// a required variable with no entry anywhere must be reported, one documented in
// both files must pass, and a read with a fallback or one that decides nothing
// must stay out of the way. A scan that only ever reports findings is as
// untrustworthy as one that only ever reports green, so both directions are here.
import fs from "fs";
import os from "os";
import path from "path";

const { scan } = require("../../scripts/env-required-check");

const FIXTURES = path.join(__dirname, "fixtures/env-required");

function materialise(name: string): string {
  const from = path.join(FIXTURES, name);
  const to = fs.mkdtempSync(path.join(os.tmpdir(), `env-required-${name}-`));
  const copy = (source: string, target: string) => {
    for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
      const nextSource = path.join(source, entry.name);
      if (entry.isDirectory()) {
        fs.mkdirSync(path.join(target, entry.name), { recursive: true });
        copy(nextSource, path.join(target, entry.name));
      } else if (entry.name.endsWith(".ts.txt")) {
        fs.copyFileSync(nextSource, path.join(target, entry.name.slice(0, -4)));
      } else {
        fs.copyFileSync(nextSource, path.join(target, entry.name));
      }
    }
  };
  copy(from, to);
  return to;
}

function run(name: string) {
  return scan({ rootDir: materialise(name), roots: ["app"] });
}

describe("the required-environment-variable check", () => {
  it("reports a variable the code refuses with a 503 over, set nowhere and mentioned only in prose", () => {
    const { findings, required } = run("caught-undocumented");
    expect(required).toHaveLength(1);
    expect(findings).toHaveLength(1);
    expect(findings[0].name).toBe("CONTACT_INBOX_EMAIL");
    expect(findings[0].envExample).toBe(false);
    expect(findings[0].deploy).toBe(false);
  });

  it("passes a required variable documented in both files", () => {
    const { findings, required } = run("documented");
    expect(required).toHaveLength(1);
    expect(findings).toHaveLength(0);
  });

  it("leaves a read with a fallback out of the required set", () => {
    const { required } = run("fallback");
    expect(required).toHaveLength(0);
  });

  it("leaves a read that decides nothing out of the required set", () => {
    const { required } = run("not-a-refusal");
    expect(required).toHaveLength(0);
  });

  it("reports a fallback that is a real destination as a silent default", () => {
    const { silent, findings } = run("silent-default");
    expect(findings).toHaveLength(0);
    expect(silent).toHaveLength(1);
    expect(silent[0].name).toBe("CONTACT_INBOX_EMAIL");
    expect(silent[0].fallback).toBe("ops@example.test");
  });

  it("leaves a placeholder fallback alone", () => {
    const { silent, findings } = run("placeholder-default");
    expect(findings).toHaveLength(0);
    expect(silent).toHaveLength(0);
  });

  it("excludes a standard platform name", () => {
    const { required, silent } = run("standard-name");
    expect(required).toHaveLength(0);
    expect(silent).toHaveLength(0);
  });

  it("counts a refusal to start as a refusal", () => {
    const { required, findings } = run("boot-refusal");
    expect(required).toHaveLength(1);
    expect(required[0].name).toBe("CORS_ORIGINS");
    expect(findings).toHaveLength(1);
  });
});
