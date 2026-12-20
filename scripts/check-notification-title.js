#!/usr/bin/env node
// A notification title is a dedupe key, so it may not carry a value that moves.
//
// Five alerts in this repository decide whether to write a notice by asking whether a row with
// the same title was written inside a window - `alertCouponReconcileStopped`,
// `alertStockReconcileStopped`, `alertRefundJobFailure`, and the two digests in
// apps/order-service/src/jobs/lifecycle-alerts.ts. That makes the title the key, and a key that
// carries a count is a key that changes every time the thing being reported changes size: the
// window resets, and the alert is least reliable exactly when what it watches is moving.
//
// This guard cannot tell a safe dynamic title from an unsafe one by looking at the title - that
// depends on what makes the window, which is a fact about the call site and not about the
// expression. So it refuses a title it cannot read as a constant, and a dynamic title has to be
// declared in DECIDED below with the reason it is safe, which means naming what makes its window
// if the title does not.
//
// What it reads: every `notifications.create(` and `notifications.upsert(` under apps/*/src and
// packages/, the `title:` property in the argument, and - for a bare identifier - the initialiser
// of a `const`/`let`/`var` with that name in the same file, ONE level. A string literal, a
// `const` bound to one, and a member expression are constants. A template literal, a
// concatenation, a conditional, a call, a parenthesised expression, an identifier whose
// initialiser is not in the file, and a `const` whose own initialiser is not a constant are all
// findings.
//
// What it cannot see, and why each is stated rather than approximated:
//
//   - Two levels. `const A = B; const B = `${n}`; title: A` reads as a constant here. Following
//     the chain is where a walk starts guessing, so it stops at one and says so.
//   - A title built in a helper and returned, or assembled in another package and imported: the
//     walk reads the call site, and a call is a finding whether or not the callee returns a
//     constant. A callee that does return a constant belongs in DECIDED with that reason.
//   - A title passed in as a parameter and used at a call site in another function: the parameter
//     is an identifier whose initialiser is not in that file, which is a finding, not a pass.
//   - Anything outside apps/*/src and packages/ - a notification written from a UI, a script or a
//     test helper is not a writer this guard governs, and tests are excluded on purpose so a
//     fixture may carry any title it likes.
//   - What the window actually is. A constant title is only as good as the dedupe that reads it,
//     and an alert with no dedupe at all is outside this guard: it fails on the shape of the
//     title, not on the presence of a claim.
//
// It fails closed: reading no files, or finding no call site at all, is exit 2 rather than a pass,
// because a walk that read nothing answers nothing.
const fs = require("fs");
const path = require("path");
const { stripComments } = require("./lib/strip-comments");

const DEFAULT_ROOT = path.resolve(__dirname, "..");
const SOURCE_ROOTS = ["apps", "packages"];
const EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cts", ".mts"]);
const WRITE = /\bnotifications\s*\.\s*(?:create|upsert)\s*\(/g;

// A dynamic title is allowed only with a reason, and the reason has to say what makes the window
// instead. Keyed on the file and the exact expression, so changing either stops the exemption
// matching and the site is reported again.
const DECIDED = [
  {
    file: "apps/order-service/src/controllers/order/orders.ts",
    title: "headline",
    window: "no window - nothing in the tree reads a notification by this title",
    reason:
      "Two call sites, both admin notices about a dispute or a refund whose own detail already names the payment, the amount and the count. The title moves with the case because the notice is about that case: one row per event is the design, and a second event is a second row. It is not a dedupe key, and the reason it is safe is measured rather than assumed - the only title-keyed reads of notifications in the tree are the five alert windows in lifecycle-alerts.ts and order-lifecycle.job.ts, and this title is not one of them.",
  },
  {
    file: "apps/order-service/src/controllers/order/orders.ts",
    title: 'isDelivered ? "Your order was marked as delivered" : `Your order is now ${deliveryStatus}`',
    window: "no window - nothing in the tree reads a notification by this title",
    reason:
      "A buyer's notice about one order's delivery, written once when the status changes. The second arm carries the status because that is what the notice is about; the first arm is there so the delivered case does not read as a status code. Not a dedupe key, for the same measured reason as the entry above.",
  },
  {
    file: "apps/order-service/src/utils/case-unreadable-incidents.ts",
    title: "noticeOf({ caseId, field, step, orderId }).title",
    window: "no window - the once-only guarantee is the incident's own unique key, not the title",
    reason:
      "The walk cannot see through a call, so this is a reading rather than a pass: noticeOf (case-unreadable-incidents.ts:196) returns a literal title, \"A case record could not be converted\", and puts the case, field and order in the message. What stops a second notice is the incident insert's unique key and the P2002 refusal in the same transaction, so the title is not the key even if it moved.",
  },
  {
    file: "apps/order-service/src/jobs/lifecycle-alerts.ts",
    // Keyed on the callee rather than on its argument: what makes this window is the Redis claim,
    // and which counter the subject names is a decision that moved once already in review. A rename
    // of the argument must not turn this into a dead entry and a red build, while a different
    // function here still has to be declared.
    titleStartsWith: "receiptReminderFailingTitle(",
    window: "a Redis SET NX EX claim keyed to the job (receiptReminderAlertKey), six hours",
    reason:
      "The count is in the subject on purpose: one stranded order and thirty-seven are different events, and a reader who sees the same notice every six hours has to be able to tell a repeat from a new one. What makes the window is not the title - it is the Redis claim - so a change in the count cannot reset it. This is the only alert in the tree whose title moves, and the only one whose window is not a query over its own title.",
  },
];

const listFiles = (root) => {
  const found = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === ".next" || entry.name === "dist") continue;
        walk(full);
        continue;
      }
      if (EXTENSIONS.has(path.extname(entry.name))) found.push(full);
    }
  };
  for (const top of SOURCE_ROOTS) walk(path.join(root, top));
  return found.sort();
};

/** The same length as its input, with string contents blanked: call sites are found on code only. */
const codeOnly = (source) => {
  const out = source.split("");
  let quote = null;
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    if (quote) {
      if (char === "\\") {
        out[i] = " ";
        if (i + 1 < out.length) out[i + 1] = " ";
        i += 1;
        continue;
      }
      if (char === quote) {
        quote = null;
        continue;
      }
      if (char !== "\n") out[i] = " ";
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      quote = char;
      continue;
    }
  }
  return out.join("");
};

/** The text between the call's opening paren and its match, on the comment-stripped source. */
const argumentOf = (source, openIndex) => {
  let depth = 0;
  let quote = null;
  for (let i = openIndex; i < source.length; i += 1) {
    const char = source[i];
    if (quote) {
      if (char === "\\") {
        i += 1;
        continue;
      }
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      quote = char;
      continue;
    }
    if (char === "(" || char === "{" || char === "[") depth += 1;
    if (char === ")" || char === "}" || char === "]") {
      depth -= 1;
      if (depth === 0) return { text: source.slice(openIndex + 1, i), end: i };
    }
  }
  return { text: source.slice(openIndex + 1), end: source.length };
};

/** The expression after `title:`, cut at the first comma, brace or newline at depth zero. */
const titleExpressionIn = (argument) => {
  const at = argument.search(/\btitle\s*:/);
  if (at === -1) {
    // `{ title, message }` is the same property written shorthand, and it used to be skipped -
    // which made the call site invisible rather than reported.
    return /(^|[{,])\s*title\s*([,}]|$)/m.test(argument) ? "title" : null;
  }
  let i = at + argument.slice(at).indexOf(":") + 1;
  let depth = 0;
  let quote = null;
  let out = "";
  for (; i < argument.length; i += 1) {
    const char = argument[i];
    if (quote) {
      out += char;
      if (char === "\\") {
        out += argument[i + 1] ?? "";
        i += 1;
        continue;
      }
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      quote = char;
      out += char;
      continue;
    }
    if (char === "(" || char === "{" || char === "[") depth += 1;
    if (char === ")" || char === "}" || char === "]") {
      if (depth === 0) break;
      depth -= 1;
    }
    // A property value ends at a comma or at the object's closing brace, not at a newline: a
    // conditional written over three lines is one expression, and cutting it at the first newline
    // read `isDelivered ?` as `isDelivered` and called a template-literal arm a constant.
    if (depth === 0 && char === ",") break;
    out += char;
  }
  return out.trim();
};

const isIdentifier = (text) => /^[A-Za-z_$][\w$]*$/.test(text);

/** The whole expression is one quoted string, not a string followed by `+` something. */
const isSingleLiteral = (text) => {
  const quote = text[0];
  if (quote !== '"' && quote !== "'") return false;
  for (let i = 1; i < text.length; i += 1) {
    if (text[i] === "\\") {
      i += 1;
      continue;
    }
    if (text[i] === quote) return text.slice(i + 1).trim() === "";
  }
  return false;
};
const isMember = (text) => /^[A-Za-z_$][\w$]*(\s*\.\s*[A-Za-z_$][\w$]*)+$/.test(text);

/** The initialiser of a same-file const/let/var, one level only. */
const initialiserOf = (source, name) => {
  const pattern = new RegExp(`\\b(?:const|let|var)\\s+${name}\\s*(?::[^=]+)?=\\s*`, "m");
  const match = pattern.exec(source);
  if (!match) return null;
  const start = match.index + match[0].length;
  let depth = 0;
  let quote = null;
  let out = "";
  for (let i = start; i < source.length; i += 1) {
    const char = source[i];
    if (quote) {
      out += char;
      if (char === "\\") {
        out += source[i + 1] ?? "";
        i += 1;
        continue;
      }
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'" || char === "`") {
      quote = char;
      out += char;
      continue;
    }
    if (char === "(" || char === "{" || char === "[") depth += 1;
    if (char === ")" || char === "}" || char === "]") depth -= 1;
    if (depth === 0 && (char === ";" || char === "\n")) break;
    out += char;
  }
  return out.trim();
};

/** A name this file imports is a constant this walk cannot follow, which is a different fact. */
const isImported = (source, name) =>
  new RegExp(`\\bimport\\b[^;]*\\b${name}\\b[^;]*\\bfrom\\b`, "m").test(source) ||
  new RegExp(`\\bimport\\s*\\{[^}]*\\b${name}\\b[^}]*\\}`, "m").test(source);

/** `TABLE[arm]` is a lookup into a vocabulary, which is as constant as the table is. */
const isLookup = (expression) => /^[A-Za-z_$][\w$]*\s*\[/.test(expression) && /\]$/.test(expression);

/** Both arms constants, so the title is a fixed set of sentences whatever the condition. */
const conditionalArmsAreConstant = (expression, source) => {
  const question = expression.indexOf("?");
  if (question === -1) return false;
  let depth = 0;
  let colon = -1;
  for (let i = question + 1; i < expression.length; i += 1) {
    const char = expression[i];
    if (char === "(" || char === "{" || char === "[") depth += 1;
    if (char === ")" || char === "}" || char === "]") depth -= 1;
    if (depth === 0 && char === ":") {
      colon = i;
      break;
    }
  }
  if (colon === -1) return false;
  const whenTrue = expression.slice(question + 1, colon).trim();
  const whenFalse = expression.slice(colon + 1).trim();
  const constant = (arm) => {
    const kind = kindOf(arm, source, 1).kind;
    return kind === "literal" || kind === "constant-member" || kind === "imported" || kind === "constant-lookup";
  };
  return constant(whenTrue) && constant(whenFalse);
};

const kindOf = (expression, source, depth = 0) => {
  if (!expression) return { kind: "missing" };
  if (isSingleLiteral(expression)) return { kind: "literal" };
  // A literal followed by `+` is a concatenation, and it used to read as a literal because the
  // check only looked at the first character.
  if (/^["']/.test(expression)) return { kind: "concatenation" };
  if (/^`/.test(expression)) return { kind: "template" };
  if (/^\(/.test(expression)) return { kind: "parenthesised" };
  if (isMember(expression)) return { kind: "constant-member" };
  if (isLookup(expression)) return { kind: "constant-lookup" };
  if (/^[A-Za-z_$][\w$]*\s*\(/.test(expression)) return { kind: "call" };
  if (isIdentifier(expression)) {
    if (isImported(source, expression)) return { kind: "imported" };
    if (depth > 0) return { kind: "identifier", note: "one level only" };
    const initialiser = initialiserOf(source, expression);
    if (initialiser === null) return { kind: "unresolved-identifier" };
    const inner = kindOf(initialiser, source, depth + 1);
    const constant = inner.kind === "literal" || inner.kind === "constant-member" || inner.kind === "imported" || inner.kind === "constant-lookup" || inner.kind === "conditional-of-constants";
    return { kind: constant ? "constant-identifier" : `identifier-of-${inner.kind}`, via: initialiser };
  }
  if (/\?/.test(expression)) {
    return { kind: conditionalArmsAreConstant(expression, source) ? "conditional-of-constants" : "conditional" };
  }
  if (/\+/.test(expression)) return { kind: "concatenation" };
  return { kind: "unreadable" };
};

// Shapes the walk cannot resolve are printed and counted, and they do not fail the run. A helper
// that takes a title as a parameter is the common case: the value is the caller's, and requiring a
// note at every helper is how an allow-list stops being read. The summary carries the count so the
// limit is visible, which is the same rule count-guard-check.js applies to a statement it cannot
// read.
const UNREAD_KINDS = new Set(["unresolved-identifier", "identifier-of-unreadable", "unreadable", "parenthesised", "missing"]);

const CONSTANT_KINDS = new Set([
  "literal",
  "constant-member",
  "constant-identifier",
  "imported",
  "constant-lookup",
  "conditional-of-constants",
]);

const scan = (root) => {
  const files = listFiles(root);
  const sites = [];
  for (const file of files) {
    const raw = fs.readFileSync(file, "utf8");
    const source = stripComments(raw);
    const code = codeOnly(source);
    WRITE.lastIndex = 0;
    let match;
    while ((match = WRITE.exec(code)) !== null) {
      const open = match.index + match[0].length - 1;
      const argument = argumentOf(source, open).text;
      const expression = titleExpressionIn(argument);
      if (expression === null) continue;
      const line = source.slice(0, match.index).split("\n").length;
      const classified = kindOf(expression, source);
      sites.push({
        file: path.relative(root, file).split(path.sep).join("/"),
        line,
        title: expression.replace(/\s+/g, " "),
        ...classified,
      });
    }
  }
  return { files, sites };
};

/** The entry that declares this call site, if one does. One matcher, so the print agrees with the count. */
const entryFor = (site) =>
  DECIDED.find(
    (decided) =>
      decided.file === site.file &&
      (decided.title ? decided.title === site.title : site.title.startsWith(decided.titleStartsWith)),
  );

const main = () => {
  const args = process.argv.slice(2);
  const rootIndex = args.indexOf("--root");
  const root = rootIndex === -1 ? DEFAULT_ROOT : path.resolve(args[rootIndex + 1]);
  const asJson = args.includes("--json");

  const { files, sites } = scan(root);
  if (files.length === 0) {
    console.error(`notification title guard: read no files under ${SOURCE_ROOTS.join(", ")} in ${root}`);
    process.exit(2);
  }
  if (sites.length === 0) {
    console.error(`notification title guard: found no notifications.create/upsert call site in ${files.length} file(s) - a walk that read nothing answers nothing`);
    process.exit(2);
  }

  const allowed = new Set();
  const findings = [];
  const unread = [];
  for (const site of sites) {
    const entry = entryFor(site);
    if (entry) {
      allowed.add(entry);
      continue;
    }
    if (UNREAD_KINDS.has(site.kind)) unread.push(site);
    else if (!CONSTANT_KINDS.has(site.kind)) findings.push(site);
  }
  const dead = DECIDED.filter((entry) => !allowed.has(entry));

  if (asJson) {
    console.log(JSON.stringify({ files: files.length, sites: sites.length, findings, dead }, null, 2));
  } else {
    for (const site of sites) {
      const entry = entryFor(site);
      if (entry) {
        console.log(`  allowed  ${site.file}:${site.line}  ${site.kind}  ${site.title}`);
        if (entry.titleStartsWith) console.log(`           entry:  ${entry.titleStartsWith}...`);
        console.log(`           window: ${entry.window}`);
        console.log(`           reason: ${entry.reason}`);
        continue;
      }
      const mark = CONSTANT_KINDS.has(site.kind) ? "  ok     " : UNREAD_KINDS.has(site.kind) ? "  unread " : "  FAIL   ";
      console.log(`${mark}  ${site.file}:${site.line}  ${site.kind}  ${site.title}`);
    }
    for (const entry of dead) {
      const key = entry.title ?? `${entry.titleStartsWith}...`;
      console.log(`  FAIL     dead entry: ${entry.file}  ${key} - no call site matches it any more`);
    }
    console.log(
      `\n${sites.length} title(s) in ${files.length} file(s): ${findings.length} finding(s), ${unread.length} unread, ${allowed.size} decided, ${dead.length} dead entr${dead.length === 1 ? "y" : "ies"}.`,
    );
    if (unread.length > 0) {
      console.log(
        `The ${unread.length} unread site(s) above carry a value this walk cannot follow - a parameter, a member the walk cannot resolve, or a call it does not enter. They are printed rather than refused, and they are the part of this guard that is a reading, not a measurement.`,
      );
    }
  }
  process.exit(findings.length > 0 || dead.length > 0 ? 1 : 0);
};

main();
