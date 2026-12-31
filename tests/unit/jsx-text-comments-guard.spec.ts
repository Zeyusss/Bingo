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
//   - a file the parser could not read is unjudged, not clean: `syntaxErrors` reports it, and the run
//     exits 2 on it rather than counting it as a pass.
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
