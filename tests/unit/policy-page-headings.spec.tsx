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

/**
 * Every class attribute that names a width and a margin as ONE token.
 *
 * The first version of this rule matched the pair in one order, inside double quotes, and the reviewer
 * measured both gaps: `className="mx-autow-[90%] p-8"` and `className='w-[90%]mx-auto'` passed it. So the
 * pair is matched in either order and in either quote style - a utility written as a second one inside
 * the same token, which is the shape that leaves both of them inert.
 *
 * `max-w-[90%]` is not a finding: the `w-` there is the tail of `max-w-`, and the pattern needs a margin
 * utility to start immediately after the width's value, which `max-w-[90%] mx-auto` never has.
 */
const gluedClassAttributes = (text: string): string[] => {
  const found: string[] = [];
  for (const match of text.matchAll(/class(?:Name)?=(?:"([^"]*)"|'([^']*)')/g)) {
    const value = match[1] ?? match[2] ?? "";
    // `(?:[a-z0-9-]+:)*` before each utility is the variant prefix - `md:`, `hover:`, `sm:`. Without it
    // `w-[90%]md:mx-auto` and `md:w-[90%]md:mx-auto` walk past the rule, and both are one token, so
    // neither utility applies; the version this replaced caught them only by accident, through `\S+?`
    // backtracking, and that accident was lost when the pattern was tightened for the other two shapes.
    const variant = "(?:[a-z0-9-]+:)*";
    const widthThenMargin = new RegExp(`${variant}w-(?:\\[[^\\]]+\\]|[a-z0-9./%-]+)${variant}m[xlr]-`).test(value);
    const marginThenWidth = new RegExp(`${variant}m[xlr]-(?:\\[[^\\]]+\\]|[a-z0-9./%-]+)${variant}w-`).test(value);
    if (widthThenMargin || marginThenWidth) found.push(value);
  }
  return found;
};

it("gives every policy page a container whose width and margins are two classes, not one token", () => {
  // Row 4166: `w-[90%]mx-auto` is one token, so neither the width nor the auto margins apply - the
  // discrimination page has never had the layout it was written for, and nothing said so because a
  // class attribute that names a utility Tailwind cannot read looks like every other one. The rule is
  // stated over the list the index renders from, so a tenth page cannot arrive with the same pair
  // glued together.
  const glued = POLICY_PAGES.flatMap((page) =>
    sourcesOf(page.slug).flatMap((source) =>
      gluedClassAttributes(source.text).map((value) => `${source.file}: ${value}`),
    ),
  );
  expect(glued).toEqual([]);
});

it("catches the pair glued in either order and in either quote style", () => {
  // The rule above is only as good as its pattern, and the pattern is what failed the first time: it
  // matched one order, in one quote style, so two of the three shapes below walked past it. This case
  // drives the detector with the shapes rather than trusting the page to contain them.
  expect(gluedClassAttributes('<div className="w-[90%]mx-auto p-8">')).toEqual(["w-[90%]mx-auto p-8"]);
  expect(gluedClassAttributes('<div className="mx-autow-[90%] p-8">')).toEqual(["mx-autow-[90%] p-8"]);
  expect(gluedClassAttributes("<div className='w-[90%]mx-auto p-8'>")).toEqual(["w-[90%]mx-auto p-8"]);
  // The variant forms: a breakpoint on the margin, and a breakpoint on both utilities. Both are one
  // token, so neither the width nor the margin applies at any width.
  expect(gluedClassAttributes('<div className="w-[90%]md:mx-auto p-8">')).toEqual(["w-[90%]md:mx-auto p-8"]);
  expect(gluedClassAttributes('<div className="md:w-[90%]md:mx-auto p-8">')).toEqual(["md:w-[90%]md:mx-auto p-8"]);
  // And the two shapes that are not findings: the pair written properly, and a max-width beside a
  // margin, which is one utility each.
  expect(gluedClassAttributes('<div className="w-[90%] mx-auto p-8">')).toEqual([]);
  expect(gluedClassAttributes('<div className="max-w-[90%] mx-auto p-8">')).toEqual([]);
  expect(gluedClassAttributes('<div className="w-full mx-auto p-8">')).toEqual([]);
  expect(gluedClassAttributes('<div className="w-1/2 ml-4 p-8">')).toEqual([]);
  // A variant on a properly written pair is not a finding either: the prefix is part of one utility.
  expect(gluedClassAttributes('<div className="md:w-[90%] md:mx-auto p-8">')).toEqual([]);
});

it("opens the discrimination policy in the container the off-platform page uses", () => {
  // The positive half: the token above is gone and the two classes are both there. A rule that only
  // forbade the glued pair would pass a page that dropped the width altogether.
  const page = sourcesOf("discrimination").find((source) => source.file === "discrimination/page.tsx");
  const container = /<div className="([^"]*)"/.exec(page?.text ?? "")?.[1] ?? "";
  expect(container.split(/\s+/)).toEqual(expect.arrayContaining(["w-[90%]", "mx-auto"]));
});
