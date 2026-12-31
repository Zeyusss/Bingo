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

  it("reports an app-level example naming a variable the code never reads", () => {
    // Row 4349: the check read the root `.env.example` and only that one, so `apps/user-ui/.env.example`
    // could name a variable that appears nowhere else in the repository and every check stayed green.
    // The fixture's app example carries one name the code reads and one it does not, so the case can see
    // the difference rather than a reader that reports every line.
    const { staleExamples } = run("stale-app-example");
    expect(staleExamples).toHaveLength(1);
    expect(staleExamples[0].name).toBe("GHOST_NAME");
    expect(staleExamples[0].file).toBe("apps/web/.env.example");
  });

  it("follows an exported constant into a bracket read, and does not count a name a comment mentions", () => {
    // Row 4349, v4. Counting a name as read when the source MENTIONED it also counts a comment, which
    // would shorten the list while the variable was still read by nothing. The fixture holds both
    // shapes: SELLER_SERVICE_INTERNAL_URL is read only as env[SELLER_SERVICE_INTERNAL_URL_ENV], where
    // a constant carries the name - one exported, one local to the file - and three names are only ever
    // mentioned in comments: a
    // TODO line, a block comment, and a constant whose only bracket read is commented out. The walk must
    // follow the first and still report the other three, which is what makes comment stripping
    // load-bearing rather than decorative.
    //
    // The fixture's sources are named .ts.txt and the harness above renames them to .ts when it
    // materialises the tree. That rename is what gives the scan a source file at all: a scan of the
    // fixture directory in place reads nothing and looks like a clean pass, so do not remove it.
    const { staleExamples } = run("constant-followed");
    expect(staleExamples.map((item: any) => item.name).sort()).toEqual([
      "COMMENTED_BLOCK_NAME",
      "COMMENTED_ONLY_NAME",
      "COMMENTED_READ_NAME",
    ]);
    expect(staleExamples.every((item: any) => item.file === "apps/web/.env.example")).toBe(true);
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

// The app-level class, and the mutation that proves it is reading the refusal.
//
// Two trees that differ in exactly one thing: the second app's next.config.js declares no build
// refusal over the variable its own code requires. Everything else - the page, the read, the
// interpolation - is the same file in both. So a green on the first and a red on the second is the
// refusal being read, not the string being found.
describe("the public-URL build refusal", () => {
  const scanApps = (name: string) =>
    scan({ rootDir: materialise(name), roots: ["apps"] });

  it("passes when the app's build refuses over the variable its code requires", () => {
    const result = scanApps("app-build-refusal");

    expect(result.unrefused).toEqual([]);
  });

  it("reds on the same app once the refusal is deleted, and names the variable and the config", () => {
    const result = scanApps("app-no-build-refusal");

    expect(result.unrefused).toHaveLength(1);
    expect(result.unrefused[0].name).toBe("NEXT_PUBLIC_SERVER_URL");
    expect(result.unrefused[0].app).toBe("apps/user-ui");
    expect(result.unrefused[0].site).toContain("apps/user-ui/src/login.ts");
    expect(result.unrefused[0].link).toContain("declares no build refusal");
  });

  it("does not carry a variable whose absence disables a feature rather than misdirecting traffic", () => {
    // The Stripe key is the neighbouring case: public by design, and the config logs rather than
    // throws for it on purpose. A class that carried it would red on a build that behaves.
    const result = scanApps("app-build-refusal");

    expect(result.unrefused.map((item: any) => item.name)).not.toContain("NEXT_PUBLIC_STRIPE_PUBLIC_KEY");
  });
});
