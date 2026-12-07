// Row 521: the route reader must not depend on there being no .tsx routes.
//
// scripts/lib/strip-comments.js walks characters and knows strings, so a `//`
// inside a URL is safe. It does not know JSX: in a .tsx file a `//` inside JSX
// text is not a comment, and an apostrophe inside JSX text is not a quote that
// opens a string. Handing it a component file therefore has two outcomes, and
// both are wrong - a `//` blanks the rest of the line, an apostrophe leaves the
// rest of the file unstripped.
//
// Nothing registers a route in a .tsx at this sha, so no verdict changes today.
// That is the reason to fix it now rather than later: the reader's safety rests
// on a fact about the tree, not on anything the reader does.
import fs from "fs";
import os from "os";
import path from "path";
import { stripForFile, readStripped } from "../../scripts/check-route-guards";

let root: string;

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "route-reader-tsx-"));
});
afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

const write = (rel: string, body: string) => {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
  return rel;
};

// JSX text with a `//` in it, and a real statement after it on the same line:
// the shape where stripping the file silently drops code the reader needed.
const COMPONENT = `const Card = () => <p>ships in 2 days // or 3</p>; router.get("/cards/:id", hasUserAccount, getCard);
`;

it("reads a component file whole, so a `//` in JSX text blanks nothing", () => {
  expect(stripForFile("apps/demo/src/router/cards.tsx", COMPONENT)).toBe(COMPONENT);
});

it("still strips comments from a .ts file", () => {
  const source = `const a = 1; // the guard is below\nrouter.get("/cards/:id", hasUserAccount, getCard);\n`;
  const out = stripForFile("apps/demo/src/router/cards.ts", source);

  expect(out).not.toContain("the guard is below");
  expect(out).toContain(`router.get("/cards/:id", hasUserAccount, getCard);`);
  // The walker blanks characters in place, so line numbers still line up.
  expect(out.length).toBe(source.length);
  expect(out.split("\n").length).toBe(source.split("\n").length);
});

it("reads the file from disk the same way it reads the text", () => {
  write("cards.tsx", COMPONENT);
  write("cards.ts", `const a = 1; // note\n`);

  expect(readStripped(root, "cards.tsx")).toBe(COMPONENT);
  expect(readStripped(root, "cards.ts")).not.toContain("note");
});

it("returns null for a file that is not there, rather than an empty string", () => {
  // A reader that answered "" here would look like a file with no routes in it.
  expect(readStripped(root, "missing.tsx")).toBeNull();
});
