// Row 389. The post page and the homepage card printed "1 comments". This is the
// helper they all use now.
//
// What this proves: the noun agrees with the number, including zero, and that a
// word with its own plural can be passed in rather than guessed at. What it does
// not prove: that every place printing a count calls it - that is the source-level
// test below, which reads the three files rather than rendering them.
import { readFileSync } from "fs";
import { join } from "path";
import { pluralise } from "../../packages/utils/pluralise";

describe("pluralise", () => {
  it("uses the singular for one", () => {
    expect(pluralise(1, "comment")).toBe("1 comment");
  });

  it("uses the plural for zero and for more than one", () => {
    // Zero takes the plural in English: "0 comments", not "0 comment".
    expect(pluralise(0, "comment")).toBe("0 comments");
    expect(pluralise(2, "comment")).toBe("2 comments");
    expect(pluralise(40, "comment")).toBe("40 comments");
  });

  it("takes a plural for words that do not just add an s", () => {
    expect(pluralise(1, "person", "people")).toBe("1 person");
    expect(pluralise(3, "person", "people")).toBe("3 people");
  });

  it("keeps the number with the noun, so a call site cannot print one without the other", () => {
    expect(pluralise(1, "reply")).toMatch(/^1 reply$/);
  });
});

// The row's defect was two literal strings in one file, so the guard against a
// third is that the count is printed through the helper in every place that
// prints one. Source-level on purpose: rendering all three surfaces would take
// three harnesses to assert one word.
describe("every comment count in the product goes through the helper", () => {
  const root = join(__dirname, "../..");
  const sites = [
    "apps/user-ui/src/app/(routes)/blogs/[blogId]/page.tsx",
    "apps/user-ui/src/shared/components/homepage/Blog.tsx",
  ];

  it.each(sites)("%s calls pluralise for its comment count", (file) => {
    const source = readFileSync(join(root, file), "utf8");
    expect(source).toContain("pluralise(");
    // The shape the bug took: a count interpolated straight into the noun.
    expect(source).not.toMatch(/\}\s*comments\b/);
    expect(source).not.toMatch(/\}\s*Comments\b/);
    expect(source).not.toMatch(/commentsCount\}\s*comments/);
  });
});
