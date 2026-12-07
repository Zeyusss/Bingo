// Source with comments blanked out, strings left alone.
//
// Two readers need this: the route-guards checker proves a handler calls a check
// that is named in a comment in another file (create-order-limiter.ts mentions
// constructEvent twice), and the CSRF caller scan must not read a registration or
// a call that is commented out as one.
//
// It walks characters rather than matching a pattern, because a `//` inside a URL
// string is not the start of a comment: cutting the line at the first `//` loses
// whatever follows it, which for a registration or a call on the same line is the
// thing being read.
//
// A comment's characters become spaces and its newlines stay where they were, so
// the result has the same length and the same line numbers as the input. That is
// what lets a reader report a line number it can compare against the file.
function stripComments(src) {
  const out = src.split("");
  let quote = null;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quote) {
      if (c === "\\") {
        i++;
      } else if (c === quote) {
        quote = null;
      }
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      quote = c;
      continue;
    }
    if (c === "/" && src[i + 1] === "/") {
      while (i < src.length && src[i] !== "\n") {
        out[i] = " ";
        i++;
      }
      i--;
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      const stop = end < 0 ? src.length : end + 2;
      for (let j = i; j < stop; j++) if (out[j] !== "\n") out[j] = " ";
      i = stop - 1;
      continue;
    }
  }
  return out.join("");
}

module.exports = { stripComments };
