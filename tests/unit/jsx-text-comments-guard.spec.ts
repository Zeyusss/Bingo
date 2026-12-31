// The guard for the class #3180 shipped twice: `//` written between two JSX elements is not a comment,
// it is a text child, and the sentence is rendered onto the page for the reader. Every suite was green
// because each one asserted what the page says; none asserted what it does not say.
//
// What this file has to prove, and each case is one of them:
//   - the guard reds a `//` text child, and names the line a reader would have to open;
//   - it reds a `/*` text child, which renders the same way;
//   - it does NOT red the four things that are not this defect: a real JSX comment `{/* ... */}`, a
//     deliberate `{"//"}` string child, a `//` inside a string literal, and a `//` in a line comment
//     in the code around the JSX;
//   - it names a URL in prose apart from a comment marker, because `https://` is the page's own
//     content and the two need different answers;
//   - a file the parser could not read is unjudged, not clean: `syntaxErrors` reports it, and the last
//     case runs the script itself in a fixture tree and reads the exit code, so the header's claim about
//     the run is a measurement and not a reading of the source.
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { analyse, syntaxErrors } = require("../../scripts/check-jsx-text-comments") as {
  analyse: (file: string, text: string) => { file: string; line: number; marker: string; kind: string; text: string }[];
  syntaxErrors: (file: string, text: string) => number;
};

const spec = (body: string) => body.trim().split("\n").map((line) => line.replace(/^\s{4}/, "")).join("\n");

it("reds a // written between two elements, and names the line", () => {
  const findings = analyse(
    "apps/user-ui/src/app/page.tsx",
    spec(`
      export default function Page() {
        return (
          <section>
            <p>Total due</p>
            // the refund line below is the only one that may say "refund"
            <p>Refund issued</p>
          </section>
        );
      }
    `),
  );

  expect(findings).toHaveLength(1);
  // The line, not only the count: a finding a reader cannot find is a finding they will not fix.
  expect(findings[0].line).toBe(5);
  expect(findings[0].marker).toBe("//");
  expect(findings[0].kind).toBe("marker");
  expect(findings[0].text).toContain("the refund line below");
});

it("reds a /* written as a text child, which renders as plainly as //", () => {
  const findings = analyse(
    "apps/user-ui/src/app/page.tsx",
    spec(`
      export default function Page() {
        return <p>Total due /* stated once */ and nothing else</p>;
      }
    `),
  );

  expect(findings.map((finding) => finding.marker)).toEqual(["/*"]);
  expect(findings[0].line).toBe(2);
});

it("accepts a real JSX comment, a deliberate string child, and a // in code around the JSX", () => {
  const clean = spec(`
    export default function Page() {
      // a line comment in the function body is a comment, not a child
      const label = "// not a child either";
      return (
        <section>
          {/* the only refund line on this page */}
          <p>{"//"}</p>
          <p>{label}</p>
        </section>
      );
    }
  `);

  expect(analyse("apps/user-ui/src/app/page.tsx", clean)).toEqual([]);
  // The same source without its JSX wrapper is not clean, which is what makes the case above a fact
  // about the guard rather than a fact about a file that happens to contain no `//`.
  const asChild = clean.replace("<p>{label}</p>", "<p>{label}</p>\n      // now a child");
  expect(analyse("apps/user-ui/src/app/page.tsx", asChild).map((finding) => finding.marker)).toEqual(["//"]);
});

it("names a URL in prose apart from a comment marker", () => {
  const findings = analyse(
    "apps/blog-service/src/app/page.tsx",
    spec(`
      export default function Page() {
        return <p>Read the policy at https://example.com/refunds before you write in.</p>;
      }
    `),
  );

  expect(findings).toHaveLength(1);
  expect(findings[0].kind).toBe("url");
});

it("reports a file it could not parse as unjudged rather than clean", () => {
  const broken = spec(`
    export default function Page() {
      return (
        <section>
          <p>Total due</p>
          // a child inside a broken parse
    `);

  expect(syntaxErrors("apps/user-ui/src/app/page.tsx", broken)).toBeGreaterThan(0);
  expect(syntaxErrors("apps/user-ui/src/app/page.tsx", spec(`
    export default function Page() {
      return <p>Total due</p>;
    }
  `))).toBe(0);
});

it("runs the entry point: exit 2 on both unjudged arms, 0 clean, 1 on a finding", () => {
  // The exit code is the half a CI step reads, and until this case existed the file pinned `analyse` and
  // `syntaxErrors` while its header said what the run does - a reading, not a measurement.
  //
  // Two things about how it is built, both measured rather than assumed:
  // - the fixture tree lives INSIDE the repository, not under os.tmpdir(). The copy resolves
  //   `require("typescript")` upward from its own directory, and a tree under /tmp has no node_modules
  //   above it: that arm exits 1 with "Cannot find module 'typescript'", so a case asserting "not 0"
  //   would go green on a crash instead of on the guard.
  // - the script is read at run time and written into the fixture. A duplicate checked in as a fixture
  //   would be tested instead of the real script and would keep passing after the real one changed.
  const source = fs.readFileSync(path.join(__dirname, "../../scripts/check-jsx-text-comments.js"), "utf8");
  const tree = (files: Record<string, string>) => {
    const dir = fs.mkdtempSync(path.join(__dirname, "../../.jsx-text-fixture-"));
    fs.mkdirSync(path.join(dir, "scripts"), { recursive: true });
    fs.writeFileSync(path.join(dir, "scripts/check-jsx-text-comments.js"), source);
    for (const [name, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      fs.writeFileSync(path.join(dir, name), body);
    }
    return dir;
  };
  const run = (files: Record<string, string>) => {
    const dir = tree(files);
    try {
      return spawnSync(process.execPath, ["scripts/check-jsx-text-comments.js"], { cwd: dir, encoding: "utf8" });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };

  // Nothing to walk: a moved or emptied root cannot read as a pass. The sentence is asserted with the
  // code, because the code alone is satisfied by a crash.
  const empty = run({});
  expect(empty.status).toBe(2);
  expect(empty.stderr).toContain("read no .tsx under apps, packages");

  // A file that does not parse is unjudged, and that outranks a finding it did see: this page carries a
  // `//` child the walk could reach and a broken tail it could not, and the run still exits 2.
  const broken = run({
    "apps/user-ui/src/app/page.tsx": 'export default function Page() {\n  return (\n    <section>\n      // rendered\n      <p>Total due</p>\n',
  });
  expect(broken.status).toBe(2);
  expect(broken.stdout).toContain("does not parse");

  // A page with a real JSX comment is clean, and says so with 0.
  const clean = run({
    "apps/user-ui/src/app/page.tsx":
      'export default function Page() {\n  return (\n    <section>\n      {/* the only refund line */}\n      <p>Total due</p>\n    </section>\n  );\n}\n',
  });
  expect(clean.status).toBe(0);

  // And the finding itself, through the entry point: exit 1, the line named.
  const finding = run({
    "apps/user-ui/src/app/page.tsx":
      'export default function Page() {\n  return (\n    <section>\n      <p>Total due</p>\n      // rendered\n      <p>Refund</p>\n    </section>\n  );\n}\n',
  });
  expect(finding.status).toBe(1);
  expect(finding.stdout).toContain("page.tsx:5");
});
