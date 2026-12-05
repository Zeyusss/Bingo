// Strip HTML tags from rich text, for the places that count or preview it
// instead of rendering it.
//
// A single `replace(/<[^>]*>/g, "")` is not enough. One pass over
// `<scr<script>ipt>` leaves `<script>`-shaped text behind, because the inner tag
// is only formed once the outer one is gone; CodeQL calls that incomplete
// multi-character sanitization. Repeating until the string stops changing takes
// the re-formed fragments too, and it terminates because every pass either
// shortens the string or leaves it alone.
//
// This is not a sanitizer and must never stand in for one. It is for a character
// count and a one-line preview, where the input is text on its way to being
// displayed as text. HTML that becomes markup is cleaned by
// packages/libs/validation/sanitizeHtml.ts instead.
export const stripHtmlTags = (html: string): string => {
  if (!html) return "";
  let result = html;
  let previous: string;
  do {
    previous = result;
    result = result.replace(/<[^>]*>/g, "");
  } while (result !== previous);
  return result;
};
