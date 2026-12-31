#!/usr/bin/env node
// `//` written as a JSX child is not a comment: it is rendered, and the reader of the page sees it.
//
// On the buyer page (#3180) a `// the refund line above is the only one that may say "refund"` sat
// between two JSX elements. Inside a function body that line is a comment; as a child of a JSX element
// it is a text node, and every suite in the tree was green because each one asserted what the page
// *does* say. None of them asserted what it does not say, so the sentence was in the rendered output
// for two rounds. The case that caught it was written by hand, in one file. This is that check for the
// whole tree.
//
//     node scripts/check-jsx-text-comments.js [--json]
//
// How it decides, and the limits worth reading before trusting the count:
//
// - It parses with `typescript` and walks the syntax tree for `JsxText`, so a sentence that merely
//   mentions `//` inside a string, a template or a regular expression is not a finding. The walk reads
//   the tree, not the file's characters.
// - A real JSX comment, `{/* ... */}`, is a `JsxExpression` with an empty expression and its `/* */` in
//   trivia, so it never appears as `JsxText`. That is why flagging every `//` in a text child is safe:
//   the only way to reach a `JsxText` is to write the characters as page content.
// - `{"//"}` is a string literal in an expression, not a text child. A page that means to print those
//   characters deliberately writes them that way and is not a finding.
// - A URL in prose (`https://...`) is a text child and contains `//`. It is reported, and named apart
//   as a URL, because the two need different answers: the URL is the page's own content and a marker
//   is a mistake. On this tree there are none.
// - It cannot see a `//` that arrives at runtime, from a variable or a fetched string. It reads source.
// - A file the parser could not read is not clean, it is unjudged: the run lists it and exits 2 rather
//   than counting it as a pass, because a text child inside a broken parse is exactly what a green
//   number would hide.
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");

const ROOT = path.resolve(__dirname, "..");
const ROOTS = ["apps", "packages"];
const SKIP = ["node_modules", "dist", ".next", "out", ".turbo", "coverage"];

const WALK = (dir, out = []) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (SKIP.includes(entry.name)) continue;
      WALK(path.join(dir, entry.name), out);
    } else if (/\.tsx$/.test(entry.name)) out.push(path.join(dir, entry.name));
  }
  return out;
};

// A `//` that begins the scheme of a URL is the page's content, not a marker somebody meant as a
// comment. It is still reported - the reader sees the characters either way - but named apart, so a
// person reading the run knows which findings are a page saying something odd and which are a mistake.
const URL_SCHEME = /[a-z][a-z0-9+.-]*:\/\//i;

const parse = (file, text) => ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

// A file the parser could not finish reading. `createSourceFile` does not throw on a syntax error; it
// returns a tree with the error recorded, so a guard that never asks would walk the part it understood
// and report a clean file.
const syntaxErrors = (file, text) => {
  const source = parse(file, text);
  return (source.parseDiagnostics ?? []).length;
};

const analyse = (file, text) => {
  const source = parse(file, text);
  const findings = [];
  const visit = (node) => {
    if (ts.isJsxText(node)) {
      const child = node.text;
      for (const marker of ["//", "/*"]) {
        if (!child.includes(marker)) continue;
        const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
        findings.push({
          file,
          line: line + 1,
          marker,
          kind: marker === "//" && URL_SCHEME.test(child) ? "url" : "marker",
          text: child.replace(/\s+/g, " ").trim().slice(0, 120),
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return findings;
};

const main = () => {
  const json = process.argv.includes("--json");
  const files = ROOTS.filter((root) => fs.existsSync(path.join(ROOT, root))).flatMap((root) => WALK(path.join(ROOT, root)));
  if (files.length === 0) {
    console.error(`jsx-text-comments: read no .tsx under ${ROOTS.join(", ")} - a walk that finds nothing has not passed`);
    process.exit(2);
  }
  const texts = files.map((file) => [path.relative(ROOT, file), fs.readFileSync(file, "utf8")]);
  const unparsed = texts.filter(([file, text]) => syntaxErrors(file, text) > 0).map(([file]) => file);
  const findings = texts.flatMap(([file, text]) => analyse(file, text));
  if (json) {
    console.log(JSON.stringify({ files: files.length, findings, unparsed }, null, 2));
  } else {
    for (const finding of findings) {
      console.log(`${finding.file}:${finding.line}  ${finding.marker} ${finding.kind === "url" ? "(in a URL)" : "(rendered as text)"}  ${finding.text}`);
    }
    for (const file of unparsed) console.log(`${file}  does not parse, so nothing here judged it`);
    const urls = findings.filter((finding) => finding.kind === "url").length;
    console.log(
      `jsx-text-comments: ${findings.length} finding(s) in ${files.length} .tsx file(s)` +
        (urls ? `, ${urls} of them a URL rather than a comment marker` : "") +
        (unparsed.length ? `; ${unparsed.length} file(s) did not parse and are unjudged` : ""),
    );
  }
  if (unparsed.length > 0) process.exit(2);
  process.exit(findings.length === 0 ? 0 : 1);
};

module.exports = { analyse, syntaxErrors };

if (require.main === module) main();
