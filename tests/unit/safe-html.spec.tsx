// Every place seller-written HTML becomes markup goes through SafeHtml, which
// cleans it with the same allow-list the services use. A script tag in a blog
// post must not reach the page as markup, whatever the API sent.
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import SafeHtml from "../../packages/ui/components/safe-html";

const render = (html: unknown) =>
  renderToStaticMarkup(React.createElement(SafeHtml, { html, className: "prose" }));

describe("SafeHtml", () => {
  it("does not render a script tag a blog post carried", () => {
    const out = render('<p>Blue kettle, barely used.</p><script>alert(document.cookie)</script>');
    expect(out).not.toMatch(/<script/i);
    expect(out).not.toContain("alert(document.cookie)");
    expect(out).toContain("<p>Blue kettle, barely used.</p>");
  });

  it("strips an event handler that would fire on load", () => {
    const out = render('<img src="https://ik.imagekit.io/a/b.webp" onerror="alert(1)">');
    expect(out).not.toMatch(/onerror/i);
    expect(out).toContain("https://ik.imagekit.io/a/b.webp");
  });

  it("strips a javascript: link and an iframe", () => {
    const out = render('<a href="javascript:alert(1)">click</a><iframe src="https://evil.example"></iframe>');
    expect(out).not.toMatch(/javascript:/i);
    expect(out).not.toMatch(/<iframe/i);
    expect(out).toContain("click");
  });

  it("keeps the formatting a seller wrote", () => {
    const out = render("<h2>Care</h2><p><strong>Hand wash</strong> only</p><ul><li>30cm</li></ul>");
    expect(out).toContain("<h2>Care</h2>");
    expect(out).toContain("<strong>Hand wash</strong>");
    expect(out).toContain("<li>30cm</li>");
  });

  it("renders nothing rather than throwing on a missing or non-string body", () => {
    expect(render(undefined)).toBe('<div class="prose"></div>');
    expect(render(null)).toBe('<div class="prose"></div>');
    expect(render({ content: "<p>x</p>" })).toBe('<div class="prose"></div>');
  });
});
