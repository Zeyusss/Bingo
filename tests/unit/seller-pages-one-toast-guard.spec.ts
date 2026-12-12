// A guard against the shape this row removed, not a behaviour test: no seller page may toast a
// server message directly. The interceptor already toasts a 5xx and a 429 for this app and marks
// the answer, so a page doing its own `toast.error(response.data.message)` puts a second message
// on screen for one failure - which is what six pages did on twelve call sites.
//
// **What this guard does not catch.** It matches the one-expression form. A page that assigns
// the message first - `const message = error?.response?.data?.message; toast.error(message);` -
// passes it, and so would any shape spread over two statements. A longer pattern would not close
// that: the next step from here is a parser, and a regex that tries to be one is how a guard
// starts passing things it was written to catch. So a green run is evidence about the one shape,
// not proof that no page does this. The durable fix is a page not importing `toast` for server
// failures at all - the helper owns that - and it is its own register row, not this one.
//
// The comment handling below has been through four shapes, each one a line-level test standing in
// for a token-level fact, and each hardening moved the boundary rather than removing it: stripping
// `/* ... */` anywhere hid a call between two strings; dropping lines that end with `*/` hid a call
// with a trailing comment; dropping lines that start with `/*` hid a call after a one-line block
// comment, which is the `eslint-disable-next-line` form. What is left keeps the code on either side
// of a block comment on the same line, and the shapes it still cannot see are the ones where the
// call is not on the line at all - the two-statement form named above, and a call split across
// lines inside a string that looks like a comment. The import ban is what closes those.
//
// Pages that own a sentence the interceptor never sees (a local validation rule, an upload that
// failed in the browser) still call toast.error directly; only the server-message form is
// banned, and it is banned by pattern rather than by a list of files so a new page cannot add it.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(process.cwd(), "apps/seller-ui/src");

const files = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? files(path) : path.endsWith(".tsx") || path.endsWith(".ts") ? [path] : [];
  });

// Comments out, code in, walking the lines with one flag. A line can close a block and carry code
// after the `*/`, and it can open and close one before its code starts - both leave the remainder
// to be read as a line, which is what the previous three versions got wrong in one direction or
// another. Only a `/*` at the start of a line opens a block; one that follows code is left with
// its line, since a complete one is not a hiding shape and an unclosed one is contrived.
const strip = (source: string): string => {
  const kept: string[] = [];
  let inBlock = false;
  for (const raw of source.split("\n")) {
    let line = raw;
    for (;;) {
      const text = line.trim();
      if (inBlock) {
        const close = text.indexOf("*/");
        if (close === -1) {
          line = "";
          break;
        }
        inBlock = false;
        line = text.slice(close + 2);
        continue;
      }
      if (text.startsWith("//")) {
        line = "";
        break;
      }
      if (text.startsWith("/*")) {
        const close = text.indexOf("*/", 2);
        if (close === -1) {
          inBlock = true;
          line = "";
          break;
        }
        line = text.slice(close + 2);
        continue;
      }
      break;
    }
    const text = line.trim();
    if (text) kept.push(text);
  }
  return kept.join("\n");
};

// The banned shape: a toast whose argument reads the answer's message, with or without a
// fallback beside it. `toastErrorOnce` is the one owner, and it does not read `.message`.
const offenderIn = (source: string): boolean =>
  /toast\.(error|success)\([^)]*response\?*\.data\?*\.message/.test(strip(source));

describe("seller pages and the shared toast", () => {
  it("never toast a server message themselves", () => {
    const offenders = files(ROOT).filter((path) => offenderIn(readFileSync(path, "utf8")));

    expect(offenders.map((p) => p.replace(process.cwd() + "/", ""))).toEqual([]);
  });

  it("still catches the shape when it sits between two strings that look like a comment", () => {
    // The first hole: the old stripper took everything from the `/*` in the first string to the
    // `*/` in the last, and the call in between went with it.
    const source = [
      'const open = "a /* b";',
      'toast.error(error?.response?.data?.message || "Could not update");',
      'const close = "c */ d";',
    ].join("\n");

    expect(offenderIn(source)).toBe(true);
  });

  it("still catches the shape on a code line with a trailing block comment", () => {
    // The second hole: dropping every line that ends with `*/` took this whole line with it.
    const source = 'export const h = (error: any) => toast.error(error?.response?.data?.message); /* fallback */';

    expect(offenderIn(source)).toBe(true);
  });

  it("still catches the shape after a one-line block comment on the same line", () => {
    // The third hole, and the shape both reviewers planted: the line starts with `/*` and carries
    // `*/`, so the old loop dropped it before the code after the comment was ever seen.
    const source = '/* eslint-disable-next-line */ toast.error(error.response.data.message);';

    expect(offenderIn(source)).toBe(true);
  });

  it("still catches the shape after a block comment closes earlier on the same line", () => {
    const source = '/* x */ export const h = (e: any) => toast.error(e?.response?.data?.message);';

    expect(offenderIn(source)).toBe(true);
  });

  it("is not fooled by a whole-line comment that names the shape", () => {
    // The helper's own doc comment reads `toast.error(error.response.data.message)` in prose.
    const source = [
      "/**",
      " * It used to be written as",
      " * toast.error(error.response.data.message)",
      " */",
      "export const x = 1;",
    ].join("\n");

    expect(offenderIn(source)).toBe(false);
  });

  it("keeps the code after a block comment closes, on the next line", () => {
    // On the next line, deliberately: the same code after the `*/` on the same line is the case
    // above, and a name that promised both would be promising more than this one checks.
    const source = [
      "/*",
      " * a note",
      " */",
      'toast.error(error?.response?.data?.message || "Could not update");',
    ].join("\n");

    expect(offenderIn(source)).toBe(true);
  });

  it("does not catch the two-statement form, which is this guard's documented limit", () => {
    // Not a pass: the header says so, and the register carries the row that closes it by taking
    // `toast` out of a page's hands for server failures rather than by a longer pattern here.
    const source = [
      "const message = error?.response?.data?.message;",
      "toast.error(message);",
    ].join("\n");

    expect(offenderIn(source)).toBe(false);
  });
});
