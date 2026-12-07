// Every caller of a guarded write has to send the token the guard requires.
//
// The rules live in scripts/check-csrf-callers.js, which runs from the CLI as
// well; this spec is what makes CI enforce them. It exists because two callers
// broke in one night - an admin button sending a bare fetch and an analytics
// event sending the axios package - and a diff review could not see either.
//
// The fixture tree under fixtures/csrf-callers is the proof that the scanner
// resolves what a call goes through rather than what it is called: the same call
// text, once on the package and once on the shared instance, has to come out
// differently. A scanner that keys on the identifier being literally `axios`
// passes both, and that is the guess this spec refuses.
import fs from "fs";
import os from "os";
import path from "path";
import { scanCsrfCallers } from "../../scripts/check-csrf-callers";

const FIXTURES = path.join(__dirname, "fixtures/csrf-callers/guarded");
const ROOT = path.join(__dirname, "../..");

// The fixture sources carry a .txt suffix so no other scanner reads them: the
// tree is deliberately wrong, and a CodeQL finding inside it would be the rule
// working rather than a defect. The copy is what puts the extensions back.
const materialise = (from: string, to: string) => {
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const source = path.join(from, entry.name);
    if (entry.isDirectory()) {
      fs.mkdirSync(path.join(to, entry.name), { recursive: true });
      materialise(source, path.join(to, entry.name));
    } else {
      fs.copyFileSync(source, path.join(to, entry.name.replace(/\.txt$/, "")));
    }
  }
};

let tree: string;
beforeAll(() => {
  tree = fs.mkdtempSync(path.join(os.tmpdir(), "csrf-callers-"));
  materialise(FIXTURES, tree);
});

afterAll(() => {
  fs.rmSync(tree, { recursive: true, force: true });
});

const files = (result: { violations: string[] }) => result.violations.map((v) => path.basename(v.split(":")[0]));

describe("the caller scan", () => {
  it("reports a call through the axios package to a guarded path", () => {
    const result = scanCsrfCallers(tree);

    expect(files(result)).toContain("barePackage.ts");
  });

  it("does not report the same call through the shared instance", () => {
    const result = scanCsrfCallers(tree);

    expect(files(result)).not.toContain("sharedInstance.ts");
  });

  it("resolves the instance imported under another name", () => {
    const result = scanCsrfCallers(tree);

    expect(files(result)).not.toContain("aliasedInstance.ts");
  });

  it("resolves a method destructured off the instance", () => {
    const result = scanCsrfCallers(tree);

    expect(files(result)).not.toContain("destructured.ts");
  });

  it("judges an absolute URL by the path it names", () => {
    const result = scanCsrfCallers(tree);

    expect(files(result)).toContain("absoluteUrl.ts");
  });

  it("counts a retry wrapper as carrying the token", () => {
    const result = scanCsrfCallers(tree);

    expect(files(result)).not.toContain("retryWrapped.ts");
  });

  it("reports a call whose URL is held in a variable, rather than passing it", () => {
    const result = scanCsrfCallers(tree);
    const reported = [...result.violations, ...result.undecided].map((entry) =>
      path.basename(entry.split(":")[0]),
    );

    expect(reported).toContain("urlInVariable.ts");
  });

  it("counts a block-bodied wrapper only when the call forwards its parameter", () => {
    // Inside a block body the call is not the wrapper's expression, so being
    // inside the wrapper proves nothing on its own. What decides it is whether the
    // call forwards the callback's parameter - the header object the wrapper
    // built. Both halves matter: the forwarding call is correct code and stays
    // clean, and the one that drops the parameter is reported.
    const result = scanCsrfCallers(tree);
    const reported = [...result.violations, ...result.undecided].map((entry) =>
      path.basename(entry.split(":")[0]),
    );

    expect(reported).not.toContain("blockWrapped.ts");
    expect(reported).toContain("blockWrappedNoForward.ts");
  });

  it("lists a target it cannot resolve at all as undecided", () => {
    const result = scanCsrfCallers(tree);

    expect(result.undecided.map((entry) => path.basename(entry.split(":")[0]))).toContain("opaqueTarget.ts");
  });

  it("does not call Set.delete or URLSearchParams.delete an HTTP write", () => {
    const result = scanCsrfCallers(tree);
    const seen = [...result.violations, ...result.undecided].map((entry) => path.basename(entry.split(":")[0]));

    expect(seen).not.toContain("notHttp.ts");
  });

  it("reads the guarded paths from the route registrations, not a list", () => {
    const result = scanCsrfCallers(tree);

    expect(result.guardedPaths.join(" ")).toContain("/widgets/:id/twist");
    // The read beside it carries no middleware, so it is not a guarded path.
    expect(result.guardedPaths.join(" ")).not.toContain('"/widgets/:id"');
  });

  it("finds nothing to report on this repository", () => {
    const result = scanCsrfCallers(ROOT);

    expect(result.violations).toEqual([]);
    // The CLI fails the run on an undecided call, so the spec has to assert the
    // same thing: two gates for one guarantee that disagree is worse than one.
    expect(result.undecided).toEqual([]);
  });
});
