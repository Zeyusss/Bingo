// The policy pages used to lay their text out by hand: 318 <br /> tags in the JSX,
// 183 of them inside a <p>, each followed by a &nbsp; run. A paragraph then broke
// wherever someone pressed return - a third of the way across, with the rest of the
// sentence back at the left margin - instead of wrapping on the container.
//
// The 183 inside paragraphs are gone, and the one that split a sentence inside a
// list item ("the Egyptian <br /> Endangered Species Act") went with them. What is
// left is 134 breaks that separate blocks rather than words: 90 directly in a
// <section> between elements, 41 inside an <li> (a <strong> or heading label from
// the body under it, or one block from the next), 2 in a div and 1 in an ol. They
// are named here per page and per container, so a new hard break anywhere fails,
// and the rule below keeps every one of them out of the middle of a sentence.
//
// The 10 &nbsp; entities that did not belong to a break are named too, so the
// hand-spacing that is still in the pages stays visible: 6 in one paragraph in
// prohibites holding "Corning" and "Ware" apart, 4 in two of its list items.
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

describe("policy pages wrap on their container instead of breaking by hand", () => {
  it("has no hard line break inside a paragraph", () => {
    const hits: string[] = [];
    for (const name of pages) {
      const { breaks } = scan(readFileSync(join(dir, name, "page.tsx"), "utf8"));
      for (const b of breaks) {
        if (b.container === "p") hits.push(`${name}:${b.line} <p>`);
      }
    }
    expect(hits).toEqual([]);
  });

  it("keeps the remaining breaks between blocks, by page and by container", () => {
    const counted: Record<string, Record<string, number>> = {};
    for (const name of pages) {
      const { breaks } = scan(readFileSync(join(dir, name, "page.tsx"), "utf8"));
      counted[name] = countBy(breaks);
    }
    expect(counted).toEqual({
      "buyer-policy": { section: 4, div: 1, ol: 1 },
      cases: { section: 8, div: 1 },
      commuinty: { section: 9 },
      "content-policy": { section: 8 },
      discrimination: {},
      handmade: { section: 16 },
      intellectual: { section: 8 },
      "off-platform": {},
      prohibites: { section: 20, ul: 2, li: 3 },
      purchies: { section: 12 },
      "seller-policy": { section: 3, li: 38 },
    });
  });

  it("never breaks a sentence, in a list item or anywhere else", () => {
    const hits: string[] = [];
    for (const name of pages) {
      const { breaks } = scan(readFileSync(join(dir, name, "page.tsx"), "utf8"));
      for (const b of breaks) {
        const before = b.before.trimEnd();
        const after = b.after.trimStart();
        // A break is structural when a tag or nothing sits on one side of it, or when
        // the text before it has finished a sentence. It is mid-sentence when prose
        // runs straight through it, which is how "the Egyptian / Endangered Species
        // Act" read.
        const openBefore = before === "" || before.endsWith(">") || /[.:!?]$/.test(before);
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
    expect(counted).toEqual({ prohibites: { p: 6, li: 4 } });
  });
});
