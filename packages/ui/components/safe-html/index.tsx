"use client";

// The one place HTML from a seller becomes markup.
//
// Every `dangerouslySetInnerHTML` that renders seller-written text goes through
// this: the blog body, the product description, the admin's blog preview, the
// seller's own blog view. One does not: the seller's rich-text editor
// (apps/seller-ui/src/shared/components/RichTextEditor.tsx) is a contentEditable
// that renders the seller's own typing into their own session and writes to the
// DOM itself while they type, so stripping on render would fight the editor. It
// is self-XSS at worst and it only ever loads a body the API already cleaned.
//
// The services clean this text when they save it and again when they serve it, so
// the API already sends clean HTML. This cleans it once more at the moment it
// becomes markup, for two reasons that outlive today's API: a row written before
// a service sanitized (or by a tool that forgets) cannot execute here, and a page
// does not have to trust that every future endpoint remembered to clean what it
// returns.
//
// It uses the same allow-list the services use, so what renders here is exactly
// what they meant to allow: formatting survives, scripts, event handlers,
// iframes and javascript: links do not.
import { sanitizeRichHtml } from "../../../libs/validation/sanitizeHtml";

export interface SafeHtmlProps {
  /** Seller-written HTML. Anything that is not a string renders nothing. */
  html?: unknown;
  className?: string;
}

const SafeHtml: React.FC<SafeHtmlProps> = ({ html, className }) => (
  <div className={className} dangerouslySetInnerHTML={{ __html: sanitizeRichHtml(html) }} />
);

export default SafeHtml;
