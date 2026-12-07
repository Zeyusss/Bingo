// Source with comments removed and strings left alone.
//
// Two readers need this: the route-guards checker proves a handler calls a check
// that is named in a comment in another file (create-order-limiter.ts mentions
// constructEvent twice), and the CSRF caller scan must not read a registration
// that is commented out as a registration.
//
// It walks characters rather than matching a pattern, because a `//` inside a URL
// string is not the start of a comment: cutting the line at the first `//` loses
// whatever follows it, which for a registration on the same line is the route.
function stripComments(src) {
  let out = "";
  let quote = null;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quote) {
      out += c;
      if (c === "\\") out += src[++i] ?? "";
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      quote = c;
      out += c;
      continue;
    }
    if (c === "/" && src[i + 1] === "/") {
      while (i < src.length && src[i] !== "\n") i++;
      out += "\n";
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      i = end < 0 ? src.length : end + 1;
      out += " ";
      continue;
    }
    out += c;
  }
  return out;
}

module.exports = { stripComments };
