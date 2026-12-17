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
      // A quote inside a regex literal's character class is not a string opener, for
      // the reason the reader below gives at the same place: the class holding both
      // quotes is a shape the position rules cannot place, and reading it as a string
      // leaves the quote open to the end of the file. That is how a write written after
      // such a class became invisible to the counter that reads this text.
      if (c !== "`" && insideCharacterClass(src, i)) continue;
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

// Comments and the contents of string literals blanked, same length, same lines.
//
// The caller scan matches call syntax with a regular expression, so a sentence in a
// comment that reads like a call - "a plain useEffect fetch (the header's popular
// searches)" - was parsed as a call site and reddened a security gate, and a call
// written inside a string was read as one too. Blanking both leaves only code a
// browser would run, while the original text stays available at the same indices for
// reading a call's arguments: the quotes and the newlines are kept, so every offset
// is unchanged.
//
// The reader has one rule above the others: it must not blank text a browser would
// run. A missed blank is a call the gate reads when it should not (visible, and one
// allowlist line to settle); a blanked call site is a caller the gate can no longer
// see at all, which is the one failure a security gate cannot report. So wherever the
// two conflict it reads text as code:
//
//   - A quote opens a string only when the character before it cannot end a name -
//     not a letter, digit, `_` or `$` - or when the word before it is a keyword
//     (`return'x'`). That is what stops an apostrophe in JSX text ("Don't") from
//     opening a quote that runs to the next one and blanks the code between them.
//   - A single- or double-quoted literal counts only when it closes on the same
//     line. A quote that does not close is left alone rather than guessed at.
//   - A template literal may span lines, and an interpolation inside it is code:
//     `${ ... }` is tracked to its matching brace, nested templates included, so a
//     call written in an interpolation is read. Only the literal segments are
//     blanked.
//   - A `/` where a value starts - after `= ( , : [ ! & | ? { ;` and the operators
//     that take an operand, or after `return` and the keywords beside it - begins a
//     regex literal, and its body is blanked to its closing unescaped `/`, character
//     classes included. `+` and `-` are deliberately absent from that set: `i++ / 2`
//     is a division, and reading it as a regex opener blanks to the next slash on the
//     line, which can be the one inside the call's own URL.
//   - A quote whose previous significant character is a `/` is inside a regex literal,
//     not the start of a string: in `if (x) /'/.test(y) || axios.post('/order/api/x')`
//     the quote in the literal would otherwise open a string that closes at the one
//     opening the call's URL, and blank the call between them.
//   - `//` immediately after a `:` is a URL written as JSX text, and `//` immediately
//     after a backslash cannot start a comment at all, because that slash is escaped.
//     The second condition is what keeps a regex the rule above does not recognise -
//     after `=>`, after `)` or `}`, which are statement and expression positions, not
//     value ones - from spelling `\/` plus `/` and blanking the rest of the line with
//     the call in it. All three positions are fixtures.
//
// What it still cannot tell apart, stated rather than hidden. In every case below the
// cost is an over-report, never a hidden call:
//   - A regex in a position the rules do not cover (after `)`, `}`, `>` or `]`) is
//     read as code, so call-shaped text inside such a literal would be reported. It
//     cannot blank a call: a literal slash inside a regex is written `\/`, and the
//     escaped-slash condition above covers that.
//   - A quote that follows a name for a reason other than the keywords listed is read
//     as code - `import x from"axios"` keeps its specifier visible - so a `//` inside
//     such a string stays visible instead of being blanked.
//
// None of that is a guarantee on its own, which is why the scan does not rely on it:
// `blankedRanges` reports every range this reader blanked with the rule that blanked
// it, and the scan reports every call-shaped token whose own span one of those ranges
// covers. A hole therefore arrives as a new entry in that report, in whatever position
// it was written, and has to be settled by a line in
// scripts/csrf-callers-suppressed.json. The limit of that report is the limit of the
// scan itself: it covers the call shapes the scan's own pattern recognises. A call it
// cannot match - `axios["post"](...)`, a call through an alias, a URL built at runtime
// - is invisible to the scan and to the suppression report alike. That predates this
// change and is not something the reader can fix; what the report guarantees is that
// no call the reader can see is lost quietly.
const KEYWORDS_BEFORE_VALUE = new Set([
  "return",
  "typeof",
  "case",
  "in",
  "of",
  "new",
  "delete",
  "void",
  "throw",
  "else",
  "do",
  "yield",
  "await",
  "instanceof",
]);

// Characters after which a `/` starts a regex literal rather than a division: every
// one of them is a position where a value starts, so a division cannot sit there.
// `<` and `>` are absent because `</p>` is a JSX closing tag, and `+` and `-` because
// `i++ / 2` is a division - in each case reading it as a regex opener blanks the rest
// of the line and can take a call with it.
const REGEX_FOLLOWS = new Set(["=", "(", ",", ":", "[", "!", "&", "|", "?", "{", ";", "*", "%", "~", "^"]);

const isNameChar = (c) => c !== undefined && /[A-Za-z0-9_$]/.test(c);

// Whether the quote at `at` sits inside a regex literal's character class.
//
// A class holding both quotes - `["']`, `['"]`, `/['"]|["']/` - is the shape the
// position rules cannot place: after a `)`, a `]` or a `>` the reader does not treat
// the `/` as opening a regex, so the class is read as code and its first quote opens a
// string that closes at the second one. Everything between them is blanked, and a call
// written after the class is a caller the scan can no longer see - the one failure this
// reader must not produce. Recognising the class closes that hole without asking the
// reader to guess a regex position it cannot know: a class belongs to a regex when a
// slash sits before it on the same line, and a quote inside one never opens a string.
// The rule can only ever prevent a blank, never cause one, which is the direction the
// header's rule asks for.
const insideCharacterClass = (src, at) => {
  let open = -1;
  for (let j = at - 1; j >= 0 && src[j] !== "\n"; j -= 1) {
    if (src[j] === "]") return false;
    if (src[j] === "[") {
      open = j;
      break;
    }
  }
  if (open < 0) return false;
  for (let j = open - 1; j >= 0 && src[j] !== "\n"; j -= 1) if (src[j] === "/") return true;
  return false;
};

// The word that ends just before `at`, or "" when the character there is not a name.
const wordBefore = (src, at) => {
  let start = at;
  while (start > 0 && isNameChar(src[start - 1])) start -= 1;
  return src.slice(start, at);
};

const previousSignificant = (src, at) => {
  for (let i = at - 1; i >= 0; i -= 1) if (!/\s/.test(src[i])) return { char: src[i], at: i };
  return null;
};

// A `/` opens a regex literal when the value before it cannot be divided: an
// operator or an opening bracket, or a keyword that takes an expression.
const regexStartsHere = (src, at) => {
  const prev = previousSignificant(src, at);
  if (!prev) return true;
  if (REGEX_FOLLOWS.has(prev.char)) return true;
  if (isNameChar(prev.char)) return KEYWORDS_BEFORE_VALUE.has(wordBefore(src, prev.at + 1));
  return false;
};

// The closing slash of a regex literal, or -1 when it does not close on this line.
const closingSlash = (src, at) => {
  let inClass = false;
  for (let j = at + 1; j < src.length; j += 1) {
    const c = src[j];
    if (c === "\\") {
      j += 1;
      continue;
    }
    if (c === "\n") return -1;
    if (inClass) {
      if (c === "]") inClass = false;
      continue;
    }
    if (c === "[") inClass = true;
    else if (c === "/") return j;
  }
  return -1;
};

function stripCommentsAndStrings(src) {
  return walkSource(src, null);
}

// The same walk, reporting what it blanked: every range and the rule that blanked it
// - a comment, a string, a regex literal or a template's own text. The caller scan
// uses this to notice a call-shaped token the strip removed, which is the one thing a
// strip must never do quietly.
function blankedRanges(src) {
  const ranges = [];
  walkSource(src, ranges);
  return ranges;
}

function walkSource(src, ranges) {
  const out = src.split("");
  const blank = (from, to, kind) => {
    if (ranges) ranges.push({ start: from, end: to, kind });
    for (let j = from; j < to && j < out.length; j += 1) if (out[j] !== "\n") out[j] = " ";
  };

  // Where the reader is: "code" is source a browser runs, "template" is the text of
  // a template literal. An interpolation pushes "code" on top of the template it
  // came from, so a nested template inside an interpolation needs no second rule.
  // The parallel depths array counts braces inside each interpolation.
  const modes = ["code"];
  const depths = [0];

  let i = 0;
  while (i < src.length) {
    const mode = modes[modes.length - 1];
    const c = src[i];

    if (mode === "template") {
      if (c === "\\") {
        i += 2;
        continue;
      }
      if (c === "`") {
        modes.pop();
        depths.pop();
        i += 1;
        continue;
      }
      if (c === "$" && src[i + 1] === "{") {
        modes.push("code");
        depths.push(0);
        i += 2;
        continue;
      }
      let end = i;
      while (
        end < src.length &&
        src[end] !== "\\" &&
        src[end] !== "`" &&
        !(src[end] === "$" && src[end + 1] === "{")
      ) {
        end += 1;
      }
      if (end > i) blank(i, end, "template");
      i = end === i ? i + 1 : end;
      continue;
    }

    if (modes.length > 1) {
      if (c === "{") {
        depths[depths.length - 1] += 1;
        i += 1;
        continue;
      }
      if (c === "}") {
        if (depths[depths.length - 1] === 0) {
          modes.pop();
          depths.pop();
        } else {
          depths[depths.length - 1] -= 1;
        }
        i += 1;
        continue;
      }
    }

    if (c === "`") {
      modes.push("template");
      depths.push(0);
      i += 1;
      continue;
    }

    if (c === '"' || c === "'") {
      const before = src[i - 1];
      const previous = previousSignificant(src, i);
      // A quote right after a `/` is inside a regex literal, not the start of a
      // string: `if (x) /'/.test(y) || axios.post('/order/api/x')` would otherwise
      // open a string at the quote in the literal and close it at the one opening the
      // call's URL, blanking the call between them.
      const opens =
        !insideCharacterClass(src, i) &&
        (previous === null || previous.char !== "/") &&
        (!isNameChar(before) || KEYWORDS_BEFORE_VALUE.has(wordBefore(src, i)));
      if (!opens) {
        i += 1;
        continue;
      }
      let close = -1;
      for (let j = i + 1; j < src.length; j += 1) {
        if (src[j] === "\\") {
          j += 1;
          continue;
        }
        if (src[j] === "\n") break;
        if (src[j] === c) {
          close = j;
          break;
        }
      }
      if (close < 0) {
        i += 1;
        continue;
      }
      blank(i + 1, close, "string");
      i = close + 1;
      continue;
    }

    if (c === "/" && src[i + 1] === "/" && src[i - 1] !== ":" && src[i - 1] !== "\\") {
      const start = i;
      while (i < src.length && src[i] !== "\n") i += 1;
      blank(start, i, "comment");
      continue;
    }

    if (c === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2);
      const stop = end < 0 ? src.length : end + 2;
      blank(i, stop, "comment");
      i = stop;
      continue;
    }

    if (c === "/" && regexStartsHere(src, i)) {
      const close = closingSlash(src, i);
      if (close < 0) {
        i += 1;
        continue;
      }
      blank(i + 1, close, "regex");
      i = close + 1;
      continue;
    }

    i += 1;
  }
  return out.join("");
}

module.exports = { stripComments, stripCommentsAndStrings, blankedRanges };
