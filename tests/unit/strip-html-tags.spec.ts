// The preview and count helpers strip tags from rich text. The helper repeats
// until nothing changes, which is what CodeQL's "incomplete multi-character
// sanitization" query wants to see; a single pass is already sound, so the early
// tests pin that property (no `<` survives) rather than a bug that existed.
//
// Row 388 is the bug that did exist: the helper removed tags without inserting
// anything, so "<p>one</p><p>two</p>" read as "onetwo" in every excerpt and every
// character count in the app. The separator tests below fail on the old helper.
import { stripHtmlTags } from "../../packages/utils/html/strip-html-tags";

describe("stripHtmlTags", () => {
  it("removes ordinary markup", () => {
    expect(stripHtmlTags("<p>Hello <strong>there</strong></p>")).toBe("Hello there");
  });

  it("leaves no tag-shaped text, whatever the nesting", () => {
    // The property, not a bug that existed: no "<" survives, so nothing can parse
    // as a tag again. The leftover letters are junk a preview shows, not markup.
    const once = "<scr<script>ipt>alert(1)</scr</script>ipt>";
    expect(stripHtmlTags(once)).not.toContain("<");
    expect(stripHtmlTags(once)).toContain("alert(1)");
    expect(stripHtmlTags("<<p>>x<</p>>")).not.toContain("<");
  });

  it("returns an empty string for nothing, so a count reads zero rather than NaN", () => {
    expect(stripHtmlTags("")).toBe("");
  });

  it("leaves text with no tags alone, including a bare comparison", () => {
    expect(stripHtmlTags("plain words, 3 > 2")).toBe("plain words, 3 > 2");
  });

  // Row 388: the separator. Every excerpt and character count in the app is
  // built on this helper, and it used to join the words either side of a block
  // boundary into one.
  it("keeps two paragraphs as two words", () => {
    expect(stripHtmlTags("<p>one</p><p>two</p>")).toBe("one two");
    expect(stripHtmlTags("<div>one</div><div>two</div>")).toBe("one two");
  });

  it("keeps a line break a space", () => {
    expect(stripHtmlTags("one<br>two")).toBe("one two");
    expect(stripHtmlTags("one<br/>two")).toBe("one two");
  });

  it("keeps list items apart", () => {
    expect(stripHtmlTags("<ul><li>a</li><li>b</li></ul>")).toBe("a b");
  });

  it("does not split a word at an inline tag", () => {
    // The guard against fixing the above with a space for every tag: an inline
    // tag inside a word is still the same word.
    expect(stripHtmlTags("<b>bo</b>ld")).toBe("bold");
    expect(stripHtmlTags("wor<span>d</span>s")).toBe("words");
    expect(stripHtmlTags("<em>a</em><em>b</em>")).toBe("ab");
  });

  it("folds the spaces a block boundary leaves behind", () => {
    expect(stripHtmlTags("<p>one</p> <p>two</p>")).toBe("one two");
    expect(stripHtmlTags("<div>\n  one  \n</div>")).toBe("one");
  });

  it("terminates on deeply nested markup", () => {
    const html = "<div>".repeat(50) + "x" + "</div>".repeat(50);
    expect(stripHtmlTags(html)).toBe("x");
  });
});
