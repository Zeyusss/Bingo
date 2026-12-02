import { sanitizeRichHtml, withCleanContent } from "@packages/libs/validation/sanitizeHtml";

describe("sanitizeRichHtml", () => {
  it("keeps normal formatting", () => {
    const html =
      '<h2>Title</h2><p><strong>bold</strong> and <em>italic</em></p><ul><li>one</li></ul>' +
      '<a href="https://example.com/x">link</a><img src="https://ik.imagekit.io/a/b.webp" alt="pic">';
    const out = sanitizeRichHtml(html);
    expect(out).toContain("<h2>Title</h2>");
    expect(out).toContain("<strong>bold</strong>");
    expect(out).toContain("<li>one</li>");
    expect(out).toContain('href="https://example.com/x"');
    expect(out).toContain('src="https://ik.imagekit.io/a/b.webp"');
  });

  it("removes scripts, event handlers and javascript links", () => {
    const out = sanitizeRichHtml(
      '<p onclick="x()">hi</p><script>alert(1)</script><img src="https://a/b.png" onerror="alert(1)">' +
        '<a href="javascript:alert(1)">bad</a><iframe src="https://evil"></iframe>',
    );
    expect(out).not.toMatch(/script|onclick|onerror|javascript:|iframe/i);
    expect(out).toContain("<p>hi</p>");
  });

  it("drops data URLs on images and adds rel on links", () => {
    expect(sanitizeRichHtml('<img src="data:text/html;base64,AAAA">')).not.toContain("data:");
    expect(sanitizeRichHtml('<a href="https://a.com" target="_blank">x</a>')).toContain("noopener");
  });

  it("returns an empty string for non-strings and cleans only content in withCleanContent", () => {
    expect(sanitizeRichHtml(undefined)).toBe("");
    const item = withCleanContent({ id: "1", content: "<p>ok</p><script>x</script>" });
    expect(item.content).toBe("<p>ok</p>");
    expect(item.id).toBe("1");
  });
});
