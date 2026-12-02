import sanitizeHtml from "sanitize-html";

/**
 * Cleans rich text from sellers (blog posts, product descriptions) before it is saved
 * and before it is sent to the UIs, which render it as HTML. Normal formatting stays:
 * bold, italic, headings, lists, quotes, links, images, tables and text alignment.
 * Scripts, event handlers, iframes, forms and javascript: links are removed.
 */
const options: sanitizeHtml.IOptions = {
  allowedTags: [
    "p", "br", "hr", "div", "span", "b", "strong", "i", "em", "u", "s", "strike", "sub", "sup",
    "h1", "h2", "h3", "h4", "h5", "h6", "ul", "ol", "li", "blockquote", "pre", "code",
    "a", "img", "table", "thead", "tbody", "tr", "th", "td",
  ],
  allowedAttributes: {
    a: ["href", "target", "rel"],
    img: ["src", "alt", "width", "height"],
    "*": ["style", "class"],
  },
  allowedStyles: {
    "*": {
      "text-align": [/^(left|right|center|justify)$/],
    },
  },
  allowedSchemes: ["http", "https", "mailto"],
  allowedSchemesByTag: { img: ["http", "https"] },
  allowProtocolRelative: false,
  transformTags: {
    a: (tagName, attribs) => ({
      tagName,
      attribs: { ...attribs, rel: "noopener noreferrer nofollow" },
    }),
  },
};

export const sanitizeRichHtml = (html: unknown): string =>
  typeof html === "string" ? sanitizeHtml(html, options) : "";

/** Returns a copy of the object with its `content` cleaned, for blog responses. */
export const withCleanContent = <T extends { content?: unknown }>(item: T): T =>
  item && typeof item.content === "string"
    ? { ...item, content: sanitizeRichHtml(item.content) }
    : item;
