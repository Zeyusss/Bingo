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
  callShapedTokens,
  blankedRanges,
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
  // Text that is not code is not a call site. The scan used to match the raw source,
  // so a comment's prose that read like a call reddened the gate - one sentence of
  // mine did - and a call written inside a string was read as one. Each case below is
  // a real violation shape (a bare axios write to a guarded path) in the wrong place.
  it.each([
    ["commentMentionsCall.ts", "a comment that mentions a call"],
    ["stringMentionsCall.ts", "a string containing a call"],
    ["commentedOutCall.ts", "a real call left commented out"],
  ])("does not report %s (%s)", (file) => {
    const result = scanCsrfCallers(tree);

    expect(files(result)).not.toContain(file);
    expect(result.undecided.map((entry: string) => path.basename(entry.split(":")[0]))).not.toContain(file);
  });

  it("still reports a real call whose URL is a template literal", () => {
    // The other half of the strip: blanking a string's contents must not blank the
    // call that uses it. This one is a bare axios write to a guarded path.
    const result = scanCsrfCallers(tree);

    expect(files(result)).toContain("templateUrlCaller.ts");
  });

  // The other direction, and the one a green run cannot show: a call the reader
  // blanks is a caller the gate can no longer see, while the file is still read and
  // every count is unchanged. Each shape below is a real bare axios write to a
  // guarded path that the reader used to blank along with the text around it - the
  // whole template in one go, the code between two apostrophes in JSX text, the rest
  // of a line whose `//` sat inside a regex literal, and the rest of a line whose
  // `//` was a URL in JSX text.
  it.each([
    ["templateInterpolationCaller.ts", "a call inside a template interpolation"],
    ["jsxApostropheCaller.tsx", "a call on a JSX line with an apostrophe before it"],
    ["regexThenCall.ts", "a call after a regex literal that contains a slash pair"],
    ["jsxUrlTextCaller.tsx", "a call after a URL written as JSX text"],
    ["regexAfterAssignCaller.ts", "a call after a slash-pair regex in a value position"],
    ["regexAfterArrowCaller.ts", "a call after a slash-pair regex that opens an arrow body"],
    ["regexAfterCallCaller.ts", "a call after a slash-pair regex that is an if body"],
    ["regexAfterBlockCaller.ts", "a call after a slash-pair regex that follows a block"],
    ["divisionAfterIncrementCaller.ts", "a call after a division following a postfix increment"],
    ["regexQuoteBodyCaller.ts", "a call after a regex whose body is a bare quote"],
  ])("still reports %s (%s)", (file) => {
    const result = scanCsrfCallers(tree);

    expect(files(result)).toContain(file);
  });

  // The invariant, and the reason it exists rather than another condition: a call the
  // reader blanks is a caller the gate can no longer see, and no list of shapes can
  // cover the next position somebody writes. So the reader reports every range it
  // blanked with the rule that blanked it, and the scan reports every call-shaped
  // token whose own span that range covers. A hole then arrives as a new entry in
  // that list, in whatever position it was written, and has to be settled by an entry
  // in scripts/csrf-callers-suppressed.json that names the rule and gives a reason.
  it("reports the call-shaped tokens the strip removes, each with the rule that removed it", () => {
    const result = scanCsrfCallers(tree);

    expect(
      result.suppressedRaw.map((token: { file: string; line: number; rule: string }) => `${token.file}:${token.line} ${token.rule}`),
    ).toEqual([
      "apps/demo-ui/src/commentMentionsCall.ts:2 comment",
      "apps/demo-ui/src/commentedOutCall.ts:5 comment",
      "apps/demo-ui/src/stringMentionsCall.ts:4 string",
      "apps/demo-ui/src/templateTextCaller.ts:7 template",
    ]);
    // All four are settled by the fixture tree's own suppression file, so none is
    // open, and no entry there is stale. Three of the four rules are exercised by a
    // fixture here; `regex` is exercised only by the mutation that widens the reader.
    expect(result.suppressed).toEqual([]);
    expect(result.allowedSuppressed.length).toBe(4);
    expect(result.unusedSuppressed).toEqual([]);
    expect(result.unkeyedSuppressed).toEqual([]);
  });

  it("fails the run when the strip removed a call and nothing settles it", () => {
    // The pin for the invariant. A swallow looks exactly like prose from the text
    // alone - this file's call sits inside a comment - so the only thing that can
    // tell them apart is that somebody has to settle it. Unsettled, it fails the run
    // and names the file and the line.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "csrf-swallow-"));
    materialise(FIXTURES, root);
    fs.writeFileSync(
      path.join(root, "apps/demo-ui/src/swallowed.ts"),
      [
        'import axios from "axios";',
        "",
        '// if (x) /\\//.test(y) || axios.post("/product/api/widgets/7/twist", {})',
        "",
      ].join("\n"),
    );
    const out: string[] = [];
    const err: string[] = [];
    const code = report(root, (line: string) => out.push(line), (line: string) => err.push(line));

    expect(code).toBe(1);
    expect(err.join("\n")).toContain("apps/demo-ui/src/swallowed.ts:3");
    expect(err.join("\n")).toContain("inside comment text");
  });

  it("keeps the call pattern in one binding, so the scan cannot outrun the report", () => {
    // Two copies of the pattern is a hole with a comment beside it: widen the scan's
    // copy and the strip still blanks what the widened copy looks for, so the call is
    // removed, unfound and unmentioned. The report is only a guarantee while the two
    // readers are the same pattern, so the pattern is defined once and the file says
    // so.
    const source = fs.readFileSync(path.join(ROOT, "scripts/check-csrf-callers.js"), "utf8");

    expect(source).toContain("const CALL = CALL_SHAPED;");
    expect(source).toContain("CALL.exec(code)");
    // Nothing may bind a second copy under that same name, whatever its body says.
    expect(source.match(/const\s+CALL\s*=\s*\//g) ?? []).toHaveLength(0);
    // The count below is a convenience, not the guard: it is a needle from the middle of
    // the pattern, so a copy that differed inside the method list would slip past it too.
    const needle = "(get|post|put|patch|delete|request)\\s*\\(|(?:\\bwindow";
    expect(source.split(needle).length - 1).toBe(1);
  });

  it("blanks a commented-out bare post(, so only the shared pattern can surface it", () => {
    // The shape a widened pattern would look for and the report would have missed with
    // two copies: the line is inside a comment, so the strip has already blanked it and
    // no scan can find it in the stripped text. It is reported only because the scan
    // and the report read the same pattern - and today that pattern does not match a
    // bare `post(`, so it is not reported at all.
    const source = fs.readFileSync(path.join(FIXTURES, "apps/demo-ui/src/commentedOutBarePost.ts.txt"), "utf8");
    const ranges = blankedRanges(source);
    const widened = /(?:^|[^\w.$])(post|put|patch)\s*\(/g;
    const tokens = [...source.matchAll(widened)].map((match) => ({
      start: (match.index ?? 0) + match[0].length - match[0].trimStart().length,
      end: (match.index ?? 0) + match[0].length,
    }));

    expect(tokens.length).toBe(1);
    const cut = ranges.filter((range: { start: number; end: number }) => tokens[0].start < range.end && range.start < tokens[0].end);
    expect(cut.map((range: { kind: string }) => range.kind)).toEqual(["comment"]);
    expect(callShapedTokens(source).map((token: { text: string }) => token.text)).toEqual([]);
  });

  it("reads a call after a both-quote character class as code, and names it as code", () => {
    // The class used to be the reader's last honest gap: a class holding both quotes is
    // not a regex position it recognised, so the class was read as code, the first quote
    // opened a string, and the call after it was blanked and reported as "inside string
    // text". That is the wrong rule for a live unguarded write - it tells a person the
    // call is not code - and count-guard-check reads the same stripped text, so in a file
    // shaped this way it lost a counted write and reported nothing at all.
    //
    // The reader knows the class now, so the call survives and is reported as what it is.
    // This case is the one the old case said should replace it: it reds on the day the
    // reader learns the class, and the day is today.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "csrf-class-"));
    materialise(FIXTURES, root);
    fs.writeFileSync(
      path.join(root, "apps/demo-ui/src/classBody.ts"),
      [
        'import axios from "axios";',
        "",
        "if (x) /['\"]/.test(x) || axios.post('/product/api/widgets/7/twist', {});",
        "",
      ].join("\n"),
    );
    const out: string[] = [];
    const err: string[] = [];
    const code = report(root, (line: string) => out.push(line), (line: string) => err.push(line));

    expect(code).toBe(1);
    expect(err.join("\n")).toContain("apps/demo-ui/src/classBody.ts:3");
    expect(err.join("\n")).toContain("writes to a guarded path");
    expect(err.join("\n")).not.toContain("inside string text");
  });

  it("still closes a genuine string that carries a quote, so the code after it is read", () => {
    // The other direction of the same rule, and the one that stops the easy version of
    // it: teaching the reader that a quote inside a class is not a string must not make
    // a real string run past its own end. `it's` closes at the double quote that ends it,
    // and the call written after it stays visible.
    const source = ['const label = "it' + "'" + 's"; axios.post("/order/api/x", { label });'].join("\n");
    const strings = blankedRanges(source).filter((range: { kind: string }) => range.kind === "string");
    // The first string is the label's own text, and it ends where its closing quote is -
    // not at the quote inside the call's URL, which is a second string and its own range.
    expect(source[strings[0].end]).toBe('"');
    expect(source.slice(strings[0].end)).toContain("axios.post(");
    expect(
      callShapedTokens(source).map((token: { text: string }) => token.text).join(" "),
    ).toContain("post(");
  });

  it("blanks no call-shaped token in any shape the reader has been taught", () => {
    // The invariant held as a property, over the shapes themselves rather than over
    // the answers: whatever the reader decides about a file, no call-shaped token in
    // the raw source may end up inside a range it blanked. Reintroduce a swallow and
    // this reds with the shape that swallowed it, before any report is printed.
    const shapes = [
      "templateInterpolationCaller.ts",
      "jsxApostropheCaller.tsx",
      "jsxUrlTextCaller.tsx",
      "regexThenCall.ts",
      "regexAfterAssignCaller.ts",
      "regexAfterArrowCaller.ts",
      "regexAfterCallCaller.ts",
      "regexAfterBlockCaller.ts",
      "regexQuoteBodyCaller.ts",
      "divisionAfterIncrementCaller.ts",
    ];
    for (const name of shapes) {
      const source = fs.readFileSync(path.join(FIXTURES, "apps/demo-ui/src", `${name}.txt`), "utf8");
      const ranges = blankedRanges(source);
      const tokens = callShapedTokens(source);

      expect(tokens.length).toBeGreaterThan(0);
      for (const token of tokens) {
        const cut = ranges.filter((range: { start: number; end: number }) => token.start < range.end && range.start < token.end);
        expect({ shape: name, token: token.text, cut }).toEqual({ shape: name, token: token.text, cut: [] });
      }
    }
  });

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
        // The anchor is the statement the call would sit in, and no call in that file is that
        // statement: an entry keyed on a line number would have gone on clearing whatever the line
        // happened to hold after the next edit above it (row 2107).
        { file: "apps/demo-ui/src/opaqueTarget.ts", call: "someOtherCall()", anchor: "const response = await someOtherCall();", reason: "stale entry" },
      ]),
    );

    const result = scanCsrfCallers(root);
    const code = report(root, () => undefined, () => undefined);

    expect(result.unusedAllowlist.length).toBe(1);
    expect(code).toBe(1);
  });

  it("keeps clearing the same call after a line is added above it, and stops when the call changes", () => {
    // The property the key needs, driven rather than argued: an anchored entry survives an edit that
    // moves the call down a file, and stops clearing it the moment the call itself changes. A key on
    // a line number passes the first half and fails the second by passing it too - it goes on
    // clearing whatever the line happens to hold (row 2107).
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "csrf-anchor-survives-"));
    materialise(FIXTURES, root);
    const file = path.join(root, "apps/demo-ui/src/anchoredRead.ts");
    fs.writeFileSync(file, ['export const readHealth = (url: string) => fetch(url);', ""].join("\n"));

    // The call as the scan records it, so the entry is worded the way a reviewer would copy it.
    const first = scanCsrfCallers(root);
    const call = first.undecidedRaw.find((entry: any) => entry.file.endsWith("anchoredRead.ts")) as any;
    expect(call).toBeTruthy();

    fs.mkdirSync(path.join(root, "scripts"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "scripts/csrf-callers-allowlist.json"),
      JSON.stringify([{ file: call.file, call: call.text, anchor: call.sourceLine, reason: "reviewed as safe" }]),
    );
    // Scoped to this file: the fixture tree carries other undecided calls, and this case is about
    // one entry and one call.
    expect(scanCsrfCallers(root).undecided.filter((line: string) => line.includes("anchoredRead.ts")).length).toBe(0);

    // A line above it, which is the edit that cost three pulls in one night.
    fs.writeFileSync(
      file,
      ["// a line somebody added above the call", 'export const readHealth = (url: string) => fetch(url);', ""].join("\n"),
    );
    expect(scanCsrfCallers(root).undecided.filter((line: string) => line.includes("anchoredRead.ts")).length).toBe(0);

    // And the call changes shape: the entry stops clearing it, and the entry itself is reported as
    // matching nothing rather than lying in wait for a future call worded the same way.
    fs.writeFileSync(
      file,
      ['export const readHealth = (url: string) => fetch(url, { method: "POST" });', ""].join("\n"),
    );
    const after = scanCsrfCallers(root);
    expect(after.undecided.filter((line: string) => line.includes("anchoredRead.ts")).length).toBe(1);
    expect(after.unusedAllowlist.length).toBe(1);
  });

  it("still treats an entry keyed on a line number as unkeyed, because that key moves", () => {
    // The shape this cut replaces, kept as a case so nobody reintroduces it: an entry carrying a
    // line and no anchor clears nothing, and the call it was meant to clear stays undecided.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "csrf-line-key-"));
    materialise(FIXTURES, root);
    const file = path.join(root, "apps/demo-ui/src/lineKeyedRead.ts");
    fs.writeFileSync(file, ['export const readHealth = (url: string) => fetch(url);', ""].join("\n"));
    const first = scanCsrfCallers(root);
    const call = first.undecidedRaw.find((entry: any) => entry.file.endsWith("lineKeyedRead.ts")) as any;

    fs.mkdirSync(path.join(root, "scripts"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "scripts/csrf-callers-allowlist.json"),
      JSON.stringify([{ file: call.file, call: call.text, line: call.line, reason: "keyed on a line" }]),
    );

    const result = scanCsrfCallers(root);
    expect(result.unkeyedAllowlist.length).toBe(1);
    expect(result.undecided.filter((line: string) => line.includes("lineKeyedRead.ts")).length).toBe(1);
  });

  it("fails an allowlist entry with no anchor, which would clear every call worded the same", () => {
    // Two identically worded calls in one file, and one entry without an anchor: it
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

  it("fails an anchored entry that clears more than one call, because that is a review of none", () => {
    // The hole the anchor alone left open, and the reason the count exists. An anchor names a
    // statement shape, not a call instance: two functions whose calls are worded identically
    // produce the same statement text, so one entry matches both, each call finds exactly one
    // entry, and both clear. On that count the statement was worse than the line number it
    // replaced, which could only ever clear one call - and the run was green while one review
    // answered for two.
    //
    // A bare root rather than the fixture tree, so the exit code below can only come from the
    // count: every other list the report fails on is empty here.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "csrf-twin-statements-"));
    fs.mkdirSync(path.join(root, "apps/demo-ui/src"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "apps/demo-ui/src/twinStatements.ts"),
      [
        "export const one = (url: string) => {",
        "  return fetch(url);",
        "};",
        "export const two = (url: string) => {",
        "  return fetch(url);",
        "};",
        "",
      ].join("\n"),
    );

    // Both calls are undecided, and they are the same statement - which is exactly what makes one
    // entry clear both.
    const first = scanCsrfCallers(root);
    expect(first.undecidedRaw.length).toBe(2);
    expect(first.undecidedRaw[0].sourceLine).toBe(first.undecidedRaw[1].sourceLine);

    fs.mkdirSync(path.join(root, "scripts"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "scripts/csrf-callers-allowlist.json"),
      JSON.stringify([
        {
          file: first.undecidedRaw[0].file,
          call: first.undecidedRaw[0].text,
          anchor: first.undecidedRaw[0].sourceLine,
          reason: "reviewed as safe",
        },
      ]),
    );

    const result = scanCsrfCallers(root);
    const errors: string[] = [];
    const code = report(root, () => undefined, (line: string) => errors.push(line));

    // The hole, visible before the count is read: one entry cleared both calls and neither was
    // left open, so every check that ran the other way round passed.
    expect(result.allowedUndecided.length).toBe(2);
    expect(result.undecided).toEqual([]);
    // And the count is what reds it, not an incidentally stale entry: the entry matched two
    // calls, so it is not in the unused list either.
    expect(result.unusedAllowlist).toEqual([]);
    expect(result.overClearedAllowlist.length).toBe(1);
    expect(result.overClearedAllowlist[0]).toContain("clears 2 calls");
    expect(errors.join("\n")).toContain("clear more than one call");
    // Nothing else in this tree is wrong, so the code below is the count's alone.
    expect(result.violations).toEqual([]);
    expect(result.unusedAllowlist).toEqual([]);
    expect(result.unkeyedAllowlist).toEqual([]);
    expect(result.unresolvedRoutes).toEqual([]);
    expect(result.suppressed).toEqual([]);
    expect(result.unusedSuppressed).toEqual([]);
    expect(code).toBe(1);
  });

  it("keeps clearing an allow-listed call when a comment is added at the end of its own line", () => {
    // The key is the line's text, and it was sliced from the file as read - so a comment at the
    // end of the call's own line became part of the anchor, and adding one cost a bump: the
    // line-number key's defect one level narrower. A comment above the call already cost
    // nothing; a comment on the line now costs nothing either, and the whole run is green.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "csrf-anchor-trailing-comment-"));
    fs.mkdirSync(path.join(root, "apps/demo-ui/src"), { recursive: true });
    const file = path.join(root, "apps/demo-ui/src/commentedRead.ts");
    fs.writeFileSync(file, ["export const readHealth = (url: string) => fetch(url);", ""].join("\n"));

    const first = scanCsrfCallers(root);
    expect(first.undecidedRaw.length).toBe(1);

    fs.mkdirSync(path.join(root, "scripts"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "scripts/csrf-callers-allowlist.json"),
      JSON.stringify([
        {
          file: first.undecidedRaw[0].file,
          call: first.undecidedRaw[0].text,
          anchor: first.undecidedRaw[0].sourceLine,
          reason: "reviewed as safe",
        },
      ]),
    );

    // A comment on the call's own line, which used to be part of the anchor.
    fs.writeFileSync(
      file,
      ["export const readHealth = (url: string) => fetch(url); // the health read", ""].join("\n"),
    );

    const result = scanCsrfCallers(root);
    const code = report(root, () => undefined, () => undefined);

    expect(result.undecided).toEqual([]);
    expect(result.allowedUndecided.length).toBe(1);
    expect(result.unusedAllowlist).toEqual([]);
    expect(result.overClearedAllowlist).toEqual([]);
    expect(code).toBe(0);
  });

  it("reads the anchor from the comment-blanked line, and still reds when the call itself changes", () => {
    // The other direction, so the fix cannot be a lenient one: the recorded anchor is the line
    // with the comment blanked, not the line with the comment tolerated, and a call that changes
    // shape still stops matching. Blanking is not stripping the call's own arguments either -
    // string contents stay in the anchor, which the seller-ui entry depends on.
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "csrf-anchor-blanked-line-"));
    fs.mkdirSync(path.join(root, "apps/demo-ui/src"), { recursive: true });
    const file = path.join(root, "apps/demo-ui/src/annotatedRead.ts");
    const annotated = 'export const readHealth = (url: string) => fetch(url, { headers: { accept: "text/plain" } }); // the health read';
    fs.writeFileSync(file, [annotated, ""].join("\n"));

    const first = scanCsrfCallers(root);
    const call = first.undecidedRaw[0];
    expect(call.sourceLine).toBe(
      'export const readHealth = (url: string) => fetch(url, { headers: { accept: "text/plain" } });',
    );

    fs.mkdirSync(path.join(root, "scripts"), { recursive: true });
    fs.writeFileSync(
      path.join(root, "scripts/csrf-callers-allowlist.json"),
      JSON.stringify([{ file: call.file, call: call.text, anchor: call.sourceLine, reason: "reviewed as safe" }]),
    );
    expect(scanCsrfCallers(root).undecided).toEqual([]);

    // The call changes shape under the same comment: the entry stops clearing it, and the entry
    // itself is reported as matching nothing rather than lying in wait.
    fs.writeFileSync(
      file,
      ['export const readHealth = (url: string) => fetch(url, { method: "POST" }); // the health read', ""].join("\n"),
    );
    const after = scanCsrfCallers(root);
    expect(after.undecided.length).toBe(1);
    expect(after.unusedAllowlist.length).toBe(1);
    expect(after.overClearedAllowlist).toEqual([]);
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
