// Strip HTML tags from rich text, for the places that count or preview it
// instead of rendering it.
//
// The loop is belt-and-braces, not a bug fix. A single pass is already sound:
// the pattern consumes from a `<` to the next `>`, so it cannot leave a `<`
// behind unless there is no `>` after it, and a lone `<` cannot form a tag. A
// brute-force check over 21,844 strings found no input where one pass re-forms a
// tag.
//
// CodeQL's "incomplete multi-character sanitization" query still flags the
// single-pass shape, and the alert is worth answering rather than suppressing, so
// this repeats until the string stops changing. It terminates because every pass
// either shortens the string or leaves it alone, and it costs one comparison on
// text that is a few hundred characters.
//
// This is not a sanitizer and must never stand in for one. It is for a character
// count and a one-line preview, where the input is text on its way to being
// displayed as text. HTML that becomes markup is cleaned by
// packages/libs/validation/sanitizeHtml.ts instead.
// Row 388. Stripping tags alone glues the words either side of a block boundary
// together: "<p>one</p><p>two</p>" came out as "onetwo" in every excerpt and every
// character count built on this helper. A block boundary is a word boundary, so
// the block tags below are replaced with a space before the rest are stripped.
// Inline tags are not: "<b>bo</b>ld" is one word, "bold", and putting a space
// there would break words apart in the middle of a preview.
//
// The separator is a space, not a newline, and that is a decision rather than a
// default. Both are one character, so a character count is the same either way;
// what differs is the preview. Both excerpt call sites render into a card or a
// list line, where a newline either collapses to a space anyway or, under a
// whitespace-preserving style, breaks the card's line - and one of them already
// folds runs of whitespace to a single space after calling this. A space is the
// one that looks the same wherever it lands. Nothing stores a length computed
// here: the two counts in the editor are component state and the seller form
// recounts from the content it holds, so no stored number was computed with the
// old output and needs recomputing.
const BLOCK_TAG =
  /<\/?(?:p|div|br|hr|li|ul|ol|dl|dd|dt|h[1-6]|blockquote|pre|figure|figcaption|table|thead|tbody|tr|td|th|section|article|header|footer|aside|nav|main)\b[^>]*>/gi;

export const stripHtmlTags = (html: string): string => {
  if (!html) return "";
  let result = html.replace(BLOCK_TAG, " ");
  let previous: string;
  do {
    previous = result;
    result = result.replace(/<[^>]*>/g, "");
  } while (result !== previous);
  // The inserted spaces double up against spaces that were already there, and a
  // leading or trailing block tag leaves an edge space. Both are the same
  // complaint in a preview, so both are folded here rather than at each caller.
  return result.replace(/\s+/g, " ").trim();
};
