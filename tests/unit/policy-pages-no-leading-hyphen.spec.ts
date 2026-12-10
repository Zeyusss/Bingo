// The policy pages carried a literal hyphen as the first character of 130 text
// nodes - paragraphs, two headings and four <strong> runs - characters in the JSX,
// not list markers, so nothing rendered them as a list and every page read like
// broken markdown. They are gone; this keeps them gone.
//
// The one exception is the contents list in commuinty, whose seven items use the
// dash as their marker because nothing else marks them: the <ol> carries
// "list pl-5" and no list-decimal, Tailwind's preflight sets list-style: none on
// ol, and this repo's compiled stylesheet has no .list rule. Those seven are named
// here so a later edit cannot quietly add an eighth, and so removing one fails.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const dir = join(__dirname, "../../apps/user-ui/src/app/(routes)/policies");
const pages = readdirSync(dir, { withFileTypes: true })
  .filter((d) => d.isDirectory() && existsSync(join(dir, d.name, "page.tsx")))
  .map((d) => d.name)
  .sort();

// Keep the guard in one place: both the repository scan and the regression case
// below execute this exact expression.
const LEADING_HYPHEN = /<(p|li|h1|h2|h3|h4|strong)\b[^>]*>\s*-/g;
const findLeadingHyphenTags = (source: string) =>
  [...source.matchAll(new RegExp(LEADING_HYPHEN.source, "g"))].map((match) => match[1]);

const MARKER_ITEMS = [
  "<li>- Using the Bingo Community</li>",
  "<li>- Forums</li>",
  "<li>- Bingo Community Ranks and Badges</li>",
  "<li>- Direct Messages</li>",
  "<li>- Squads</li>",
  "<li>- Branding</li>",
  "<li>- Seller Events</li>",
];

describe("policy pages do not open a text node with a hyphen", () => {
  it("reads all eleven policy pages", () => {
    expect(pages).toEqual([
      "buyer-policy",
      "cases",
      "commuinty",
      "content-policy",
      "discrimination",
      "handmade",
      "intellectual",
      "off-platform",
      "prohibites",
      "purchies",
      "seller-policy",
    ]);
  });

  it("has no paragraph, list item, heading or strong run whose text starts with a hyphen", () => {
    const hits: string[] = [];
    for (const name of pages) {
      const source = readFileSync(join(dir, name, "page.tsx"), "utf8");
      const lines = source.split("\n");
      // \s covers the case where the text starts on the line after the tag, which
      // is most of them; a tag cannot contain a ">" so this stays inside one.
      const pattern = new RegExp(LEADING_HYPHEN.source, "g");
      let match;
      while ((match = pattern.exec(source))) {
        const line = source.slice(0, match.index).split("\n").length;
        if (MARKER_ITEMS.includes(lines[line - 1].trim())) continue;
        hits.push(`${name}:${line} <${match[1]}>`);
      }
    }
    expect(hits).toEqual([]);
  });

  it("catches a leading hyphen in every heading level used by policy pages", () => {
    const source = "<h1>-Heading</h1><h2>-Heading</h2><h3>-Heading</h3>";
    expect(findLeadingHyphenTags(source)).toEqual(["h1", "h2", "h3"]);
  });

  it("keeps the seven contents-list items whose dash is their only marker", () => {
    const commuinty = readFileSync(join(dir, "commuinty/page.tsx"), "utf8");
    for (const item of MARKER_ITEMS) expect(commuinty).toContain(item);
  });
});
