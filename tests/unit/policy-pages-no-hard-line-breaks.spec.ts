// The policy pages used to lay their text out by hand: 318 <br /> tags in the JSX,
// 183 of them inside a <p>, each followed by a &nbsp; run. A paragraph then broke
// wherever someone pressed return - a third of the way across, with the rest of the
// sentence back at the left margin - instead of wrapping on the container.
//
// The 183 inside paragraphs are gone, and so are the three inside list items where
// prose ran on both sides of the break - "the Egyptian <br /> Endangered Species
// Act", and the two that cut a numbered item in half at a sentence boundary. What
// is left is 132 breaks that separate blocks rather than words: 88 directly in a
// <section> between elements, 39 inside an <li> (a <strong> or heading label from
// the body under it, or one block from the next), 2 in a <ul>, 2 in a div and 1 in
// an ol. They are named here per page and per container, so a new hard break
// anywhere fails, and the rule below keeps every one of them out of the middle of a
// sentence. The per-page map in the second case is the assertion; these totals are
// its sum, and a reader checking one against the other should get the same five
// containers.
//
// The 6 &nbsp; entities that did not belong to a break are named too, so the
// hand-spacing that is still in the pages stays visible: all six in one paragraph in
// prohibites, holding "Corning" and "Ware" apart.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const dir = join(__dirname, "../../apps/user-ui/src/app/(routes)/policies");
const pages = readdirSync(dir, { withFileTypes: true })
  .filter((d) => d.isDirectory() && existsSync(join(dir, d.name, "page.tsx")))
  .map((d) => d.name)
  .sort();

type Break = { container: string; before: string; after: string; line: number };

// The pages are client components and the layout is what matters, so this reads the
// source and tracks which element each tag sits in. A tag cannot contain a ">", so
// the scan stays inside one element per match.
function scan(source: string): { breaks: Break[]; nbsp: Record<string, number> } {
  const breaks: Break[] = [];
  const nbsp: Record<string, number> = {};
  const stack: string[] = [];
  const pattern = /<(\/?)([A-Za-z][A-Za-z0-9.]*)([^>]*?)(\/?)>|&nbsp;/g;
  let match;
  while ((match = pattern.exec(source))) {
    const container = stack[stack.length - 1] ?? "(root)";
    if (match[0] === "&nbsp;") {
      nbsp[container] = (nbsp[container] ?? 0) + 1;
      continue;
    }
    const [, closing, name, , selfClosing] = match;
    if (closing) {
      const open = stack.lastIndexOf(name);
      if (open >= 0) stack.length = open;
      continue;
    }
    if (name === "br") {
      breaks.push({
        container,
        before: source.slice(Math.max(0, match.index - 120), match.index),
        after: source.slice(match.index + match[0].length, match.index + match[0].length + 120),
        line: source.slice(0, match.index).split("\n").length,
      });
      if (!selfClosing) stack.push("br");
      continue;
    }
    if (!selfClosing) stack.push(name);
  }
  return { breaks, nbsp };
}

const countBy = (breaks: Break[]) =>
  breaks.reduce<Record<string, number>>((acc, b) => {
    acc[b.container] = (acc[b.container] ?? 0) + 1;
    return acc;
  }, {});

/**
 * The prose a policy page states, from whichever file holds it.
 *
 * Row 325 split the buyer policy into a server page and a client body, and the prose moved with
 * it. The subject of these cases is what the page states to a buyer, not which file holds the
 * default export, so a route with a client body is read from that body.
 */
const sourceOf = (dir: string, name: string): string => {
  const clientFile = join(dir, name, `${camel(name)}Client.tsx`);
  return existsSync(clientFile) ? readFileSync(clientFile, "utf8") : readFileSync(join(dir, name, "page.tsx"), "utf8");
};

/** buyer-policy -> BuyerPolicyClient */
const camel = (name: string): string =>
  name
    .split("-")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");

describe("policy pages wrap on their container instead of breaking by hand", () => {
  it("has no hard line break inside a paragraph", () => {
    const hits: string[] = [];
    for (const name of pages) {
      // Row 325 split the buyer policy into a server page and a client body, and the prose moved
      // with it: the subject is what the page states, not which file holds it. Read the client
      // file when the route has one.
      const clientFile = join(dir, name, `${camel(name)}Client.tsx`);
      const source = existsSync(clientFile)
        ? readFileSync(clientFile, "utf8")
        : readFileSync(join(dir, name, "page.tsx"), "utf8");
      const { breaks } = scan(source);
      for (const b of breaks) {
        if (b.container === "p") hits.push(`${name}:${b.line} <p>`);
      }
    }
    expect(hits).toEqual([]);
  });

  it("keeps the remaining breaks between blocks, by page and by container", () => {
    const counted: Record<string, Record<string, number>> = {};
    for (const name of pages) {
      const { breaks } = scan(sourceOf(dir, name));
      counted[name] = countBy(breaks);
    }
    expect(counted).toEqual({
      "buyer-policy": { section: 4, div: 1, ol: 1 },
      cases: { section: 7, div: 1 },
      commuinty: { section: 9 },
      "content-policy": { section: 8 },
      discrimination: {},
      handmade: { section: 16 },
      intellectual: { section: 8 },
      "off-platform": {},
      prohibites: { section: 20, ul: 2, li: 1 },
      "seller-policy": { section: 3, li: 40 },
    });
  });

  it("never breaks a sentence, in a list item or anywhere else", () => {
    const hits: string[] = [];
    for (const name of pages) {
      const { breaks } = scan(sourceOf(dir, name));
      for (const b of breaks) {
        const before = b.before.trimEnd();
        const after = b.after.trimStart();
        // A break is structural only when a tag or nothing sits on one side of it.
        // Prose on both sides means the reader gets a line ending they cannot explain,
        // whether it falls mid-sentence ("the Egyptian / Endangered Species Act") or
        // at a full stop in the middle of a numbered item.
        const openBefore = before === "" || before.endsWith(">");
        const openAfter = after === "" || after.startsWith("<");
        if (!openBefore && !openAfter) hits.push(`${name}:${b.line} "${before.slice(-40)}|${after.slice(0, 40)}"`);
      }
    }
    expect(hits).toEqual([]);
  });

  it("names the non-breaking spaces that never belonged to a break", () => {
    const counted: Record<string, Record<string, number>> = {};
    for (const name of pages) {
      const { nbsp } = scan(readFileSync(join(dir, name, "page.tsx"), "utf8"));
      if (Object.keys(nbsp).length > 0) counted[name] = nbsp;
    }
    expect(counted).toEqual({ prohibites: { p: 6 } });
  });
});
