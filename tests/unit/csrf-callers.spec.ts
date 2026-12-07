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
import {
  scanCsrfCallers,
  report,
  appsFilesOnDisk,
  appsFilesRead,
  unreadAppFiles,
} from "../../scripts/check-csrf-callers";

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

  it("fails on an allowlist entry that matches no call", () => {
    // An entry that matches nothing is not a review: it waits for a future call
    // with the same text and clears it without anyone reading it.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "csrf-allowlist-"));
    materialise(FIXTURES, root);
    fs.mkdirSync(path.join(root, "scripts"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "scripts/csrf-callers-allowlist.json"),
      JSON.stringify([
        { file: "apps/demo-ui/src/opaqueTarget.ts", call: "someOtherCall()", line: 999, reason: "stale entry" },
      ]),
    );

    const result = scanCsrfCallers(root);
    const code = report(root, () => undefined, () => undefined);

    expect(result.unusedAllowlist.length).toBe(1);
    expect(code).toBe(1);
  });

  it("fails an allowlist entry with no line, which would clear every call worded the same", () => {
    // Two identically worded calls in one file, and one entry without a line: it
    // cleared both and the run passed, so one review answered for two calls - and
    // for every other call someone words the same way later.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "csrf-unkeyed-"));
    materialise(FIXTURES, root);
    fs.writeFileSync(
      path.join(root, "apps/demo-ui/src/twinCalls.ts"),
      [
        'export const pokeA = (url: string) => fetch(`${url}/poke`, { method: "POST" });',
        'export const pokeB = (url: string) => fetch(`${url}/poke`, { method: "POST" });',
        "",
      ].join("\n"),
    );

    // The text the scan records for the call, so the entry is worded exactly as a
    // reviewer would copy it.
    const first = scanCsrfCallers(root);
    const call = first.undecidedRaw[0].text;

    fs.mkdirSync(path.join(root, "scripts"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "scripts/csrf-callers-allowlist.json"),
      JSON.stringify([{ file: "apps/demo-ui/src/twinCalls.ts", call, reason: "reviewed as safe" }]),
    );

    const result = scanCsrfCallers(root);
    const code = report(root, () => undefined, () => undefined);

    expect(result.unkeyedAllowlist.length).toBe(1);
    expect(result.allowedUndecided).toEqual([]);
    expect(result.undecided.length).toBe(2);
    expect(code).toBe(1);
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

  it("reads a literal options object with no method as a GET", () => {
    // The path this reads has a guarded write on it, so a call whose method is
    // read as unknown matches the write and is reported as a violation on a read.
    // fetch defaults to GET and these objects carry credentials only.
    const result = scanCsrfCallers(tree);

    expect(files(result)).not.toContain("literalOptionsGet.ts");
  });

  it("reads the callback parameter in every spelling this repo uses", () => {
    // async, typed, and bare - three spellings of the same parameter, all three
    // forwarding it as the headers value. A pattern that knows only `(headers)`
    // reports all three, and the typed one is what callbacks here actually look
    // like.
    const result = scanCsrfCallers(tree);
    const reported = [...result.violations, ...result.undecided].map((entry) =>
      path.basename(entry.split(":")[0]),
    );

    expect(reported).not.toContain("retryAsyncParam.ts");
    expect(reported).not.toContain("retryTypedParam.ts");
    expect(reported).not.toContain("retryBareParam.ts");
  });

  it("reports a wrapper callback that uses its parameter anywhere but the headers", () => {
    // The parameter appears in the arguments, so "mentioned in the call" clears
    // it - but it is in the body, and the request leaves with no token. The
    // headers value is the only thing that carries it.
    const result = scanCsrfCallers(tree);
    const reported = [...result.violations, ...result.undecided].map((entry) =>
      path.basename(entry.split(":")[0]),
    );

    expect(reported).toContain("retryParamInBody.ts");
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

  it("resolves a route path held in a top-level constant", () => {
    // `const POKE = "/widgets/:id/poke"; router.post(POKE, userCsrf, poke)` is the
    // same guarded write as a quoted path. Reading only a quoted first argument
    // skipped the registration, so the route was not a guarded path and a caller
    // of it was matched against nothing and passed unread.
    const result = scanCsrfCallers(tree);

    expect(result.guardedPaths.join(" ")).toContain("/widgets/:id/poke");
    expect(files(result)).toContain("constPathCaller.ts");
  });

  it("does not read a registration inside a comment", () => {
    // A commented-out registration is not a registration, in a line comment or a
    // block comment. Reading one turns the run red on a route that does not exist,
    // and the caller fixtures below it are matched against nothing.
    const result = scanCsrfCallers(tree);
    const reported = [...result.violations, ...result.undecided].map((entry) =>
      path.basename(entry.split(":")[0]),
    );

    expect(reported).not.toContain("commentedCaller.ts");
    expect(reported).not.toContain("blockedCaller.ts");
  });

  it("still reads a registration whose line holds a string with //", () => {
    // Stripping comments has to know strings: `"https://example.com/docs"` on the
    // same line as the registration is not a comment, and a reader that cuts the
    // line there loses the route and passes a tokenless caller.
    //
    // This one does not fail on the reader before the stripper existed - there was
    // no stripper to break it. It is a guard against a bad one, not a reproducer of
    // the gap, and it should not be counted as proof that the gap was closed.
    const result = scanCsrfCallers(tree);

    expect(files(result)).toContain("docsCaller.ts");
  });

  it("does not resolve a constant that a suffix is added to", () => {
    // `BASE + "/:id/take"` starts with a name that resolves. Taking the first term
    // registers a guarded path that does not exist, the real route goes unread, and
    // the run passes - a guarded path in the wrong place, which is worse than the
    // skip it replaced because nothing shows up as unresolved.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "csrf-concat-"));
    fs.mkdirSync(path.join(root, "apps/demo-service/src/routes"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "apps/demo-service/src/routes/concat.routes.ts"),
      [
        'import { Router } from "express";',
        'import { anyCsrf } from "../../../../packages/middleware/csrf";',
        'import { takeWidget } from "../controllers/widget";',
        "",
        "const router = Router();",
        'const BASE = "/demo/api/tail";',
        "",
        'router.post(BASE + "/:id/take", anyCsrf, takeWidget);',
        "",
        "export default router;",
        "",
      ].join("\n"),
    );

    const code = report(root, () => undefined, () => undefined);
    const result = scanCsrfCallers(root);

    expect(code).toBe(1);
    expect(result.unresolvedRoutes).toHaveLength(1);
    expect(result.unresolvedRoutes[0]).toContain('BASE + "/:id/take"');
    // And it is not registered as a guarded path at its first term.
    expect(result.guardedPaths.join(" ")).not.toContain("/demo/api/tail");
  });

  it("reports a registration whose path it cannot read", () => {
    // A minimal tree on purpose: the shared fixture tree already holds deliberate
    // violations, so a run that exits 1 there proves nothing about this rule. Here
    // the only thing in the tree is a guarded write this reader cannot resolve and
    // the caller it would have been matched against. The old reader exits 0 with
    // that write sitting in the tree unread; this one exits 1 naming the file and
    // the argument.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "csrf-unresolved-"));
    fs.mkdirSync(path.join(root, "apps/demo-service/src/routes"), { recursive: true });
    fs.mkdirSync(path.join(root, "apps/demo-ui/src"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "apps/demo-service/src/routes/unresolved.routes.ts"),
      [
        'import { Router } from "express";',
        'import { anyCsrf } from "../../../../packages/middleware/csrf";',
        'import { pokeWidget } from "../controllers/widget";',
        "",
        "const router = Router();",
        'const PREFIX = "/widgets";',
        'const pathFor = (name: string) => `${PREFIX}/${name}`;',
        "",
        'router.post(pathFor(":id/poke"), anyCsrf, pokeWidget);',
        "",
        "export default router;",
        "",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(root, "apps/demo-ui/src/pokeCaller.ts"),
      [
        'import axios from "axios";',
        "",
        "export const poke = (id: string) => axios.post(`/product/api/widgets/${id}/poke`, {});",
        "",
      ].join("\n"),
    );

    const code = report(root, () => undefined, () => undefined);
    const result = scanCsrfCallers(root);

    // The exit code first: on the reader without this rule the run passes with the
    // write sitting in the tree unread, and that is the statement worth failing on.
    expect(code).toBe(1);
    expect(result.unresolvedRoutes).toHaveLength(1);
    expect(result.unresolvedRoutes[0]).toContain("unresolved.routes.ts pathFor");
  });

  it("finds nothing to report on this repository", () => {
    const result = scanCsrfCallers(ROOT);

    expect(result.violations).toEqual([]);
    // The CLI fails the run on an undecided call, so the spec has to assert the
    // same thing: two gates for one guarantee that disagree is worse than one.
    expect(result.undecided).toEqual([]);
  });

  // The gate against a lost subtree, held to the disk rather than to a number: a
  // walk that read every file under apps has nothing unread, and one that lost a
  // subtree names what it lost.
  it("reads every file under apps that is on the disk", () => {
    const read = appsFilesRead(ROOT);

    expect(unreadAppFiles(ROOT, read)).toEqual([]);
    expect(appsFilesOnDisk(ROOT).length).toBe(read.length);
  });
});

// A scan that finds nothing passes every comparison it makes, and "every caller
// sends a token" is true of no callers at all. The comparison against the disk is
// what makes the run mean something: it fails when the tree the scan reads stops
// containing what it reads, not only when what it reads is wrong.
describe("an empty scan is a failure", () => {
  it("refuses a root with no guarded paths and no clients", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "csrf-empty-"));
    fs.mkdirSync(path.join(root, "apps"), { recursive: true });
    const out: string[] = [];
    const err: string[] = [];
    expect(report(root, (line: string) => out.push(line), (line: string) => err.push(line))).toBe(1);
    expect(err.join("\n")).toContain("no source files under apps");
  });

  // A partial read is a mismatch, not a smaller number: the file the walk did not
  // read is on the disk for the same glob, and it is named.
  it("names a file under apps the walk did not read", () => {
    const read = appsFilesRead(ROOT);
    const dropped = read[0];
    const unread = unreadAppFiles(ROOT, read.filter((file: string) => file !== dropped));

    expect(unread).toEqual([dropped]);
  });
});
