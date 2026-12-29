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

/**
 * The text of the heading that starts at `at`, as a reader hears it.
 *
 * Takes the level from the tag rather than from a loop counter, so one scan can answer for every
 * level at once: the question the case asks is which heading comes first, and a loop over levels
 * answers a different one - which heading is the most important - and answers it about the whole
 * file rather than about the point the reader has reached.
 */
const headingTextAt = (text: string, at: number, level: number): string => {
  const close = text.indexOf(`</h${level}>`, at);
  const body = close === -1 ? text.slice(at) : text.slice(at, close);
  return body.replace(/^<h[1-6][^>]*>/, "").replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim();
};

/**
 * The first heading in one source by document order, with where it sits.
 *
 * The case this replaces asked each level in turn, 1 to 6, whether the file contained one anywhere,
 * and returned the first level that matched. So the lowest-numbered heading won and the offset
 * never entered: an `<h2>Before the title</h2>` at offset 40 above an `<h1>` at 400 answered level 1
 * with the h1's text, and the page passed a case whose own comment says it takes "the first heading
 * in the document order the reader meets" (row 4129).
 */
const firstHeadingOf = (text: string): { level: number; at: number; text: string } | null => {
  const match = /<h([1-6])[\s>]/.exec(text);
  if (!match) return null;
  const level = Number(match[1]);
  return { level, at: match.index, text: headingTextAt(text, match.index, level) };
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
    // One scan for the earliest `<h[1-6]>` rather than a level at a time, because the property is
    // "nothing comes before the title" and the numbering cannot answer that - a section label above
    // the title is an h2 at a lower offset, and it is what a screen reader announces first.
    const first = sources
      .map((source) => ({ file: source.file, heading: firstHeadingOf(source.text) }))
      .find((entry) => entry.heading) ?? null;
    expect({
      slug: page.slug,
      file: first?.file ?? null,
      level: first?.heading?.level ?? null,
      text: first?.heading?.text ?? null,
    }).toEqual({ slug: page.slug, file: expect.any(String), level: 1, text: page.title });
  }
});

it("puts no heading above the title in a file that carries the title", () => {
  // The other half of the same property, and the half a page-local scan can see: in any source that
  // contains the page's h1, that h1 is the first heading in the file. A page that opens with a
  // section label passes a case that only asks whether an h1 exists somewhere (row 4129).
  for (const page of POLICY_PAGES) {
    for (const source of sourcesOf(page.slug)) {
      const h1 = /<h1[\s>]/.exec(source.text);
      if (!h1) continue;
      const first = firstHeadingOf(source.text);
      expect({ file: source.file, level: first?.level ?? null, h1IsFirst: first?.at === h1.index }).toEqual({
        file: source.file,
        level: 1,
        h1IsFirst: true,
      });
    }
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
