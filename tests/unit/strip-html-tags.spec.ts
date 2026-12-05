// The preview and count helpers strip tags from rich text. The helper repeats
// until nothing changes, which is what CodeQL's "incomplete multi-character
// sanitization" query wants to see; a single pass is already sound, so these
// tests pin the property (no `<` survives) rather than a bug that existed.
import { stripHtmlTags } from "../../packages/utils/html/strip-html-tags";

describe("stripHtmlTags", () => {
  it("removes ordinary markup", () => {
    expect(stripHtmlTags("<p>Hello <strong>there</strong></p>")).toBe("Hello there");
  });

  it("keeps going until no tag can be formed, so a re-formed tag does not survive", () => {
    // One pass leaves "<script>" behind out of the remainder. What matters is the
    // guarantee, not the leftover text: no "<" is left, so nothing can parse as a
    // tag again. The leftover letters are junk a preview shows, not markup.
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

  it("terminates on deeply nested markup", () => {
    const html = "<div>".repeat(50) + "x" + "</div>".repeat(50);
    expect(stripHtmlTags(html)).toBe("x");
  });
});
