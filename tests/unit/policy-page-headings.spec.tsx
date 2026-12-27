// Every policy page opens with the title its card carries, and nothing lettered gets there first.
//
// The eight pages this started as each opened differently: "Intellectual policies" under a card
// reading "Intellectual Property Policy", "Handmade" under "Handmade Policy", "Cases policies" under
// "Cases Policy", a seller page whose first heading was a lettered label ("a-What can be sold on
// Bingo") because it had no title of its own at all. A screen reader's outline is built from these,
// so the first thing it announced on a page someone opens when something has gone wrong was "a".
//
// The convention is held here rather than in eight strings: the list the index renders from is the
// list this case reads, so a tenth policy page added without a title, or a directory added without a
// line in the list, fails - which is the part that stops the drift coming back.
import fs from "fs";
import path from "path";
import { POLICY_PAGES } from "../../apps/user-ui/src/shared/configs/policy-pages";

const POLICIES_DIR = path.join(__dirname, "..", "..", "apps", "user-ui", "src", "app", "(routes)", "policies");

/** A page's own source plus any component in its folder, since a page may hand its body over. */
const sourcesOf = (slug: string): Array<{ file: string; text: string }> => {
  const dir = path.join(POLICIES_DIR, slug);
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(".tsx"))
    .sort((a, b) => (a === "page.tsx" ? -1 : b === "page.tsx" ? 1 : a.localeCompare(b)))
    .map((name) => ({ file: `${slug}/${name}`, text: fs.readFileSync(path.join(dir, name), "utf8") }));
};

const headings = (text: string, level: number): string[] => {
  const pattern = new RegExp(`<h${level}[^>]*>([\\s\\S]*?)</h${level}>`, "g");
  const found: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text))) found.push(match[1].replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim());
  return found;
};

it("opens every policy page with an h1 carrying the title its card shows", () => {
  for (const page of POLICY_PAGES) {
    const sources = sourcesOf(page.slug);
    // The first heading in the document order the reader meets: the page, then what it renders.
    let first: { level: number; text: string } | null = null;
    for (const source of sources) {
      for (const level of [1, 2, 3, 4, 5, 6]) {
        const at = source.text.search(new RegExp(`<h${level}[\\s>]`));
        if (at < 0) continue;
        const text = headings(source.text.slice(at), level)[0] ?? "";
        if (!first) first = { level, text };
        break;
      }
      if (first) break;
    }
    expect({ slug: page.slug, heading: first }).toEqual({ slug: page.slug, heading: { level: 1, text: page.title } });
  }
});

it("keeps one h1 per page, so the outline has one title and not a list of labels", () => {
  for (const page of POLICY_PAGES) {
    const h1s = sourcesOf(page.slug).flatMap((source) => headings(source.text, 1));
    expect({ slug: page.slug, h1s: h1s.length }).toEqual({ slug: page.slug, h1s: 1 });
    expect({ slug: page.slug, h1: h1s[0] }).toEqual({ slug: page.slug, h1: page.title });
  }
});

it("keeps a lettered section label out of the outline", () => {
  // The shape the seller page had: "a-What can be sold on Bingo" as an h1, first in the outline.
  // Lettered labels are h3s under their section's h2, where they read as a sub-item rather than as
  // the page's name.
  for (const page of POLICY_PAGES) {
    const labelled = sourcesOf(page.slug)
      .flatMap((source) => [1, 2].flatMap((level) => headings(source.text, level)))
      .filter((text) => /^[a-zA-Z][.\-)]/.test(text));
    expect({ slug: page.slug, labelled }).toEqual({ slug: page.slug, labelled: [] });
  }
});

it("lists every policy directory, and every listed page has one", () => {
  const onDisk = fs
    .readdirSync(POLICIES_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  const listed = POLICY_PAGES.map((page) => page.slug).sort();
  // Both directions: a directory nothing links to is a page nobody can reach, and a listed slug with
  // no directory is a card that 404s.
  expect({ unlisted: onDisk.filter((slug) => !listed.includes(slug)), missing: listed.filter((slug) => !onDisk.includes(slug)) }).toEqual({
    unlisted: [],
    missing: [],
  });
});
