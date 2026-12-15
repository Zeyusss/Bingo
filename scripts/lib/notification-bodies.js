// What a notification body says about an order, and where the order it names comes from.
//
// One reader, used by three things: the read list (which projections have to carry `orderNumber`
// before a body can print it), the register of bodies that are not fixed yet, and the scan that
// keeps the next notification from interpolating a raw id. Written once because a second reader
// is where the two would drift - a scan that disagrees with the enumeration it was built from is
// worse than no scan.
//
// It follows what a body actually uses, not what happens to be nearby: `message: orderId` is the
// route's parameter, `message: \`Order ${order.id}\`` is the row `order` was assigned from, and a
// body built by a helper is reported as a helper call so the caller can decide. The nearest
// `prisma.orders.find*` above a body is NOT evidence - at orders.ts:4889 it is a permission check
// for a different purpose, and a projection edit there would add a field to a read the notice
// never sees.
//
// Two things it cannot see, both named rather than guessed at:
//
// - A body composed by a helper in another file. `message: helpNotificationBody(input)` prints
//   whatever that helper builds, and the helper's own text is not in this file. Those are found
//   through ORDER_HELPERS, the list of helpers known to put an order in a sentence; a new one is
//   invisible until it is added here. That is why the register exists: the scan is a ratchet over
//   a known set, not a proof that no other body exists.
// - A body whose text is built somewhere else entirely and passed in. Nothing in the call site
//   says an order is in it.
//
// And what a parameter is worth: a parameter type is proof of what the helper was PROMISED, not
// of what the caller READ. A helper typed `order: { ... orderNumber: string | null }` says the
// field is on the row it is handed, and the compiler holds every caller to that - which is why
// the field is required there rather than optional. It cannot say the caller's read selected the
// field; only a full-row read, or that same compiler error at the call site, can. This reader
// sees one file at a time and never sees a caller, so it reports the parameter as proof of the
// contract and nothing more.

const OPEN = { "(": ")", "{": "}", "[": "]" };

const closeOf = (source, open) => {
  const stack = [];
  for (let i = open; i < source.length; i++) {
    const c = source[i];
    if (OPEN[c]) stack.push(OPEN[c]);
    else if (c === ")" || c === "}" || c === "]") {
      stack.pop();
      if (stack.length === 0) return i;
    }
  }
  return source.length - 1;
};

const lineOf = (source, index) => source.slice(0, index).split("\n").length;

/**
 * Helpers that put an order in a sentence. A body that calls one is a body that names an order.
 *
 * Kept as a list because the reader does not follow imports: it reads one file at a time, and a
 * helper's text lives in another. Adding a name here is how a new helper becomes visible to the
 * scan; forgetting to is how a body stays invisible, which the register cannot fix for a helper
 * nobody has listed.
 */
const ORDER_HELPERS = ["helpNotificationBody", "sellerClosedWithoutRefundMessage"];

/** Every `notifications.create({ ... })` call, with the text of its message and title values. */
const notificationCalls = (source) => {
  const calls = [];
  for (const match of source.matchAll(/notifications\.create\s*\(/g)) {
    const open = (match.index ?? 0) + match[0].length - 1;
    const text = source.slice(open, closeOf(source, open) + 1);
    const value = (key) => {
      const at = text.indexOf(`${key}:`);
      if (at < 0) return null;
      const start = at + key.length + 1;
      return text.slice(start, start + 400).trim();
    };
    calls.push({ line: lineOf(source, match.index ?? 0), text, message: value("message"), title: value("title") });
  }
  return calls;
};

/**
 * Where `name` is declared, nearest ABOVE the call.
 *
 * The nearest one, not the first in the file: `message` and `title` are declared in a dozen
 * functions of orders.ts and case-decision.ts, and taking the first match reads a different
 * function's body - which is how a body that prints the fragment in one branch of five was
 * counted as printing the number.
 */
const declarationOf = (source, call, name) => {
  const pattern = new RegExp(`(?:const|let)\\s+${name}\\b`, "g");
  let best = null;
  for (const match of source.matchAll(pattern)) {
    const line = lineOf(source, match.index ?? 0);
    if (line <= call.line) best = match.index ?? 0;
    else if (best === null) {
      best = match.index ?? 0;
      break;
    } else break;
  }
  return best;
};

/**
 * The text a body really prints: a literal, or the pieces the sentence is made of in this file.
 *
 * A message is often not one value. `message: buyerCopy.message` is a const holding the builder's
 * answer; `message: receiverId === order.userId ? buyerMessage : sellerMessage` is two consts
 * chosen between. Reading only the value at the key sees neither, which is how a sentence whose
 * every branch had been fixed still read as printing the id.
 *
 * So the names in the value are followed to their declarations, bounded: a name is followed only
 * when it is declared in this file and its declaration builds a sentence (a template literal or a
 * call), and at most three of them. Following everything a message mentions would pull in the
 * order read itself and make every body look like it printed whatever the read carried.
 */
const bodyText = (source, call) => {
  const raw = call.message ?? "";
  const named = /^([A-Za-z_$][\w$]*)(?:\.[A-Za-z_$][\w$]*)?\s*[,}]/.exec(raw);
  if (named) {
    const at = declarationOf(source, call, named[1]);
    if (at !== null && at >= 0) return source.slice(at, at + 800);
  }
  // A value chosen between two consts: `receiverId === order.userId ? buyerMessage : sellerMessage`.
  const parts = [raw];
  const ternary = /^[^?]*\?\s*([A-Za-z_$][\w$]*)\s*:\s*([A-Za-z_$][\w$]*)\s*[,}]/.exec(raw);
  for (const name of ternary ? [ternary[1], ternary[2]] : []) {
    const at = declarationOf(source, call, name);
    if (at !== null && at >= 0) parts.push(source.slice(at, at + 800));
  }
  return parts.join(" ");
};

/**
 * The text of a `message` that is a shorthand property rather than a key.
 *
 * `notifications.create({ data: { title, message, ... } })` is how a body built in branches is
 * written, and the value is the local `message`. Reading only `message:` misses it entirely -
 * which is how case-decision.ts's body stayed out of the count while four of its five branches
 * printed the number and the fifth printed the fragment.
 */
const shorthandBody = (source, call) => {
  if (call.message !== null) return null;
  if (!/(?:^|[{,\s])message\s*[,}]/.test(call.text)) return null;
  const at = declarationOf(source, call, "message");
  return at !== null && at >= 0 ? source.slice(at, at + 1200) : null;
};

/** The helper a body delegates to, when its message is a call rather than a literal or a name. */
const helperOf = (call) => {
  const raw = (call.message ?? "").trim();
  const called = /^([A-Za-z_$][\w$]*)\s*\(/.exec(raw);
  if (!called) return null;
  return ORDER_HELPERS.includes(called[1]) ? called[1] : null;
};

/**
 * Calls to the number-aware helpers that leave the number out.
 *
 * `orderRef(orderId)` and `sellerClosedWithoutRefundMessage(orderId)` both fall back to the
 * six-character fragment when the number is not passed, and neither is a type error - so a body
 * that prints the number in four branches and the fragment in the fifth reads as done to
 * everything that only asks whether the word `orderRef` appears. The arity is the fact: a call
 * with one argument is the fallback.
 */
const NUMBER_HELPERS = { orderRef: 2, sellerClosedWithoutRefundMessage: 2 };

const fallbackCalls = (text) => {
  const found = [];
  for (const [name, arity] of Object.entries(NUMBER_HELPERS)) {
    for (const match of text.matchAll(new RegExp(`\\b${name}\\(`, "g"))) {
      const open = (match.index ?? 0) + match[0].length - 1;
      const inside = text.slice(open + 1, closeOf(text, open));
      // A comma inside a nested call or an object does not separate arguments; depth is counted
      // so `orderRef(fn(a, b), n)` is two arguments and `orderRef(a)` is one.
      let depth = 0;
      let commas = 0;
      for (const c of inside) {
        if (OPEN[c]) depth += 1;
        else if (c === ")" || c === "}" || c === "]") depth -= 1;
        else if (c === "," && depth === 0) commas += 1;
      }
      const args = inside.trim() === "" ? 0 : commas + 1;
      if (args < arity) found.push(`${name}(${inside.trim().replace(/\s+/g, " ").slice(0, 60)})`);
    }
  }
  return found;
};

/**
 * The top-level `?` and its matching `:`, if this value is a ternary.
 *
 * Strings are skipped rather than searched: a `?` inside a template literal is text, and a
 * notice whose sentence contains a question mark is not a branch.
 */
const skipString = (value, start) => {
  const quote = value[start];
  for (let i = start + 1; i < value.length; i++) {
    if (value[i] === "\\") i += 1;
    else if (value[i] === quote) return i;
  }
  return value.length;
};

const splitTernary = (value) => {
  let depth = 0;
  let question = -1;
  for (let i = 0; i < value.length; i++) {
    const c = value[i];
    if (c === "`" || c === '"' || c === "'") { i = skipString(value, i); continue; }
    if (OPEN[c]) depth += 1;
    else if (c === ")" || c === "}" || c === "]") depth -= 1;
    else if (c === "?" && depth === 0) { question = i; break; }
  }
  if (question < 0) return null;
  let nested = 0;
  depth = 0;
  for (let i = question + 1; i < value.length; i++) {
    const c = value[i];
    if (c === "`" || c === '"' || c === "'") { i = skipString(value, i); continue; }
    if (OPEN[c]) depth += 1;
    else if (c === ")" || c === "}" || c === "]") depth -= 1;
    else if (c === "?" && depth === 0) nested += 1;
    else if (c === ":" && depth === 0) {
      if (nested === 0) {
        return [value.slice(0, question).trim(), value.slice(question + 1, i).trim(), value.slice(i + 1).trim()];
      }
      nested -= 1;
    }
  }
  return null;
};

/**
 * Where the `message` value ends inside the call text.
 *
 * The value is sliced with a fixed window, so it runs past the message and into the next
 * properties (`..., creatorId: req.user.id`). For a ternary that matters: the tail turns the
 * second branch into "sellerMessage, creatorId: ...", which is not a name and prints nothing.
 */
const valueEnd = (raw) => {
  let depth = 0;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (c === "`" || c === '"' || c === "'") { i = skipString(raw, i); continue; }
    if (OPEN[c]) depth += 1;
    else if (c === ")" || c === "}" || c === "]") depth -= 1;
    // The value ends at the first thing that closes it: the property's comma, or the object or
    // call it sits in. Anything after that is the next property, not part of the sentence.
    else if (depth === 0 && (c === "," || c === "}" || c === ")")) return i;
  }
  return raw.length;
};

/**
 * The texts a body prints, one per branch.
 *
 * A ternary is not one sentence: `isBuyer ? buyerMessage : sellerMessage` prints whatever that
 * branch holds, and asking whether the JOIN of them mentions the number lets one branch answer
 * for the other. Half the readers then get the fragment while the register calls the body done -
 * which is exactly the delivery-dispute notice this reader was extended to see.
 */
const bodyBranches = (source, call, text) => {
  const raw = (call.message ?? "").trim();
  // A shorthand `message` and a plain literal are one text each: `bodyText` already resolved
  // them, and there is no branch to split.
  if (!raw) return [text];
  const value = raw.slice(0, valueEnd(raw));
  const split = splitTernary(value);
  if (!split) return [text];
  const [, yes, no] = split;
  return [yes, no].flatMap((branch) => {
    const named = /^([A-Za-z_$][\w$]*)(?:\.[A-Za-z_$][\w$]*)?$/.exec(branch.replace(/[,}]$/, "").trim());
    if (named) {
      const at = declarationOf(source, call, named[1]);
      if (at !== null && at >= 0) return [source.slice(at, at + 800)];
    }
    return [branch];
  });
};

/** The order identifiers a piece of body text uses. */
const orderIdUses = (text) => {
  const uses = new Set();
  for (const match of text.matchAll(/\$\{\s*([A-Za-z_$][\w$]*)(?:\.(?:id|orderId))?\s*\}/g)) {
    const name = match[1];
    if (/^(order|orderId|ref|refundedOrder|orderCase|row|existingOrder|freshOrders)$/.test(name)) uses.add(name);
  }
  for (const match of text.matchAll(/\borderRef\(\s*([A-Za-z_$][\w$.]*)/g)) uses.add(`orderRef:${match[1]}`);
  // The row-taking forms. A body that prints the number this way names an order too, and
  // leaving them out made the count drop the moment a body was fixed - which is the wrong
  // direction for a number that is supposed to measure the work left.
  for (const match of text.matchAll(/\borderReferenceOf\(\s*([A-Za-z_$][\w$.]*)/g)) uses.add(`orderReferenceOf:${match[1]}`);
  for (const match of text.matchAll(/\borderNumberOf\(\s*([A-Za-z_$][\w$.]*)/g)) uses.add(`orderNumberOf:${match[1]}`);
  // The row whose number is handed to a builder: `orderNumber: order.orderNumber`. The sentence
  // is built elsewhere, but the row it names is this one, and that is what provenance needs.
  for (const match of text.matchAll(/\borderNumber\s*:\s*([A-Za-z_$][\w$]*)\.orderNumber\b/g)) uses.add(match[1]);
  return [...uses];
};

/** The row a use reads, with the helper prefix and any index taken off: `orders[0]` -> `orders`. */
const rowOf = (use) => use.replace(/^(?:orderRef|orderReferenceOf|orderNumberOf):/, "").replace(/\[[^\]]*\]$/, "");

/**
 * Whether the text prints the order's short number rather than only its id.
 *
 * This is what makes a body "done": it reads the number off the row (`orderNumber`), or it hands
 * the row to one of the helpers that prefer it (`orderRef`, `orderReferenceOf`). A body that
 * mentions both is done - the fragment is the fallback for a row that has no number yet, and the
 * fallback is the thing that must not be the only branch.
 */
const printsTheNumber = (text) =>
  /\borderNumber\b/.test(text) ||
  /\borderRef\(/.test(text) ||
  /\borderNumberOf\(/.test(text) ||
  /\borderReferenceOf\(/.test(text);

/**
 * The line the enclosing function starts on, so a lookup cannot walk into the one above it.
 *
 * This is the boundary the reader needs and the fixed 120-line window was a bad proxy for it:
 * the refund webhook's body sits 900 lines below the read that feeds it, so the window gave up
 * and reported the body's source as unknown - while a body inside a helper that takes its order
 * as a parameter would happily resolve to some unrelated `const order` in the function above.
 * Both are the same bug in opposite directions.
 *
 * Which declaration is the enclosing one cannot be answered by proximity, and both simpler
 * answers were measured and are wrong. The nearest declaration above a body can be a helper
 * declared earlier in the same function, which encloses nothing; taking it cuts the window below
 * the read that feeds the body. The nearest UNINDENTED declaration can be the top of the file,
 * which encloses everything; taking it credits a body with a read from the function above - a
 * body inside a function declared two spaces in, printing `${order.id}` where `order` is declared
 * in the function above it, came back as a prisma-read carrying the number, and the second is the
 * defect this fixes: that shape is not in this tree today - the sweep's output is identical under
 * both answers - so the case below is the one that holds it, and the day a body like it arrives
 * the reader is ready. The first answer does lose real reads on this tree: orders.ts:3413 (a
 * `for (const refundedOrder of refundedOrders)` over a read that selects the number) and
 * orders.ts:5589 (the handler's own `order` read). So the boundary is the innermost declaration
 * whose brace range actually contains the body line.
 */
const FUNCTION_START = /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function\b|const\s+[A-Za-z_$][\w$]*\s*=\s*(?:async\s*)?\(|class\b)/;

/** The offset `line` starts at, counting from 1. */
const lineStart = (source, line) => {
  let at = 0;
  for (let i = 1; i < line; i++) {
    const next = source.indexOf("\n", at);
    if (next < 0) return source.length;
    at = next + 1;
  }
  return at;
};

/**
 * `source` with the inside of every string literal and comment blanked, at the same length, so a
 * brace in a message and an apostrophe in a comment are not braces. A template literal is
 * blanked whole, `${...}` included: both the `${` and the `}` go, so the removal stays balanced.
 */
const blankStrings = (source) => {
  const out = source.split("");
  for (let i = 0; i < source.length; i++) {
    const quote = source[i];
    if (quote === "/" && source[i + 1] === "/") {
      while (i < source.length && source[i] !== "\n") {
        out[i] = " ";
        i++;
      }
      continue;
    }
    if (quote === "/" && source[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      const stop = end < 0 ? source.length : end + 2;
      for (let j = i; j < stop; j++) if (source[j] !== "\n") out[j] = " ";
      i = stop - 1;
      continue;
    }
    if (quote !== '"' && quote !== "'" && quote !== "`") continue;
    for (let j = i + 1; j < source.length; j++) {
      if (source[j] === "\\") {
        out[j] = " ";
        j++;
        continue;
      }
      if (source[j] === quote) {
        i = j;
        break;
      }
      if (source[j] !== "\n") out[j] = " ";
    }
  }
  return out.join("");
};

/**
 * The `{` that opens a declaration's body, from just after its name.
 *
 * The first brace at parenthesis depth zero, so an object literal in a default parameter is not
 * mistaken for the body. A declaration with no body (`const X = (a) => a + 1`) has none, and
 * says so rather than guessing at the next brace in the file.
 */
const bodyBrace = (source, from) => {
  let depth = 0;
  for (let i = from; i < source.length; i++) {
    const c = source[i];
    if (c === "(") depth++;
    else if (c === ")") depth--;
    else if (c === "{" && depth === 0) return i;
    else if (c === ";" && depth === 0) return -1;
  }
  return -1;
};

/** The 0-based line the innermost declaration containing `line` starts on, or 0 for the top. */
const enclosingDeclaration = (source, line) => {
  const at = lineStart(source, line);
  const scan = blankStrings(source);
  let best = -1;
  const re = new RegExp(FUNCTION_START.source, "gm");
  let match;
  while ((match = re.exec(source))) {
    const brace = bodyBrace(scan, match.index);
    if (brace < 0 || brace > at) continue;
    if (closeOf(scan, brace) < at) continue;
    if (match.index > best) best = match.index;
  }
  return best < 0 ? 0 : lineOf(source, best) - 1;
};

/** Where `variable` comes from, inside the same function: a prisma read, a loop, a parameter. */
const provenance = (source, line, variable) => {
  const lines = source.split("\n");
  const from = Math.min(lines.length - 1, line - 1);
  const boundary = enclosingDeclaration(source, line);
  for (let i = from; i >= boundary; i--) {
    const text = lines[i];
    if (new RegExp(`(?:const|let)\\s+${variable}\\b\\s*(?::[^=]+)?=`).test(text)) {
      const read = lines.slice(i, i + 12).join(" ");
      const isRead = /\.orders\.find(?:Many|Unique|First)\(/.test(read);
      // `select` or `include`, by which comes FIRST at the top level: an `include` whose nested
      // relation carries its own `select` (the usual `include: { shop: { select: ... } }`) reads
      // as a select read to a plain test, and a full row was being reported as one that might
      // not carry the number.
      const selectAt = read.search(/\bselect:\s*\{/);
      const includeAt = read.search(/\binclude:\s*\{/);
      const select = selectAt >= 0 && (includeAt < 0 || selectAt < includeAt);
      return {
        kind: isRead ? "prisma-read" : "assignment",
        at: i + 1,
        read: read.replace(/\s+/g, " ").slice(0, 200),
        orderNumber: /orderNumber/.test(read),
        select,
        // Three answers, not two. A read with a select carries the number only if the select
        // names it; a read with no select carries the whole row; anything else - a transaction,
        // a parameter, a value built in another function - is UNKNOWN, and unknown is not a pass.
        carriesNumber: isRead ? (select ? /orderNumber/.test(read) : true) : null,
      };
    }
    // The signature only: from the function's first line to the line that closes it. A window
    // of "the next forty lines" runs past the end of the signature into the bodies of the
    // functions below, which is how dropping `orderNumber` from one parameter still passed.
    const closeAt = lines.findIndex(
      (candidate, index) => index > boundary && index <= from && /^\s*\)\s*(?::[^=]+)?(?:=>|\{)/.test(candidate),
    );
    const signature = lines
      .slice(boundary, closeAt > boundary ? closeAt + 1 : boundary + 1)
      .join(" ");
    const parameter = new RegExp(`\\b${variable}\\s*:\\s*\\{[^}]*\\borderNumber\\b`).exec(signature);
    if (parameter) {
      // A helper's order arrives as a parameter, and its type is the only thing in this file
      // that says whether the row carries a number. A parameter typed with `orderNumber` is
      // proof of the same kind a select is; one typed without it is proof of the opposite, and
      // the body stays open until the type says otherwise.
      return {
        kind: "parameter",
        at: boundary + 1,
        read: `parameter ${variable}: ${parameter[0].replace(/\s+/g, " ").slice(0, 160)}`,
        orderNumber: true,
        select: false,
        carriesNumber: true,
      };
    }
    const loop = new RegExp(`for\\s*\\(\\s*const\\s+${variable}\\s+of\\s+([A-Za-z_$][\\w$]*)`).exec(text);
    if (loop) {
      const inner = provenance(source, i + 1, loop[1]);
      return { kind: "loop", at: i + 1, over: loop[1], ...inner, read: `for (const ${variable} of ${loop[1]}) -> ${inner.read ?? ""}` };
    }
  }
  return { kind: "unknown", at: null, read: null, orderNumber: false, select: false };
};

/**
 * Every notification body in `root` that names an order, with its status.
 *
 * `resolved` means the body prints the short number. `open` means it names an order some other
 * way, and the register has to say why it is not fixed yet. A helper-composed body has no
 * identifier to follow, so its provenance is the helper itself.
 */
/**
 * Whether the number a body prints actually comes from a row that carries one.
 *
 * `printsTheNumber` answers a question about words: does the sentence mention the number. This
 * answers the one that matters, and the difference is a live defect - `orderReferenceOf(row)`
 * falls back to `#` plus the last six characters of the id, so a body whose read stopped
 * selecting `orderNumber` goes back to printing the fragment while every word-level check still
 * calls it done. The reviewer found exactly that by deleting one field from one select.
 *
 * So each way of printing the number is held to what it can prove:
 *
 * - `orderRef(id, number)` with two arguments passes the number in. Done, whatever the row has.
 * - `orderReferenceOf(row)` prints the number or the fragment, silently. Done only when the row
 *   is known to carry it - an unknown row is not a pass, which is the whole point.
 * - `${row.orderNumber}` is the same claim written out, and is held to the same rule.
 * - `orderNumberOf(row)` answers null and makes the caller decide, so a body that branches on
 *   the answer is done: the fallback there is a sentence somebody wrote, not a silent one.
 */
const readsTheNumber = (uses, provenanceOf, text) => {
  const escaped = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const numberUses = uses.filter((use) => /^(?:orderRef|orderReferenceOf|orderNumberOf):/.test(use));

  for (const use of numberUses) {
    const found = provenanceOf.find((entry) => entry.use === use);
    if (use.startsWith("orderRef:")) continue;
    if (use.startsWith("orderNumberOf:")) {
      const branches = /\borderNumber\s*\?/.test(text) || /if\s*\(\s*!?\s*orderNumber\b/.test(text);
      if (!branches) return false;
      continue;
    }
    if (found?.carriesNumber !== true) return false;
  }

  for (const use of uses.filter((entry) => !entry.includes(":"))) {
    const printsField = new RegExp(`\\b${escaped(use)}\\.orderNumber\\b`).test(text);
    if (!printsField) continue;
    const found = provenanceOf.find((entry) => entry.use === use);
    if (found?.carriesNumber !== true) return false;
  }

  return true;
};

const scan = (root, readFile, listFiles) => {
  const bodies = [];
  for (const file of listFiles(root)) {
    const source = readFile(file);
    if (!source.includes("notifications.create")) continue;
    for (const call of notificationCalls(source)) {
      const helper = helperOf(call);
      const text = call.message === null ? shorthandBody(source, call) ?? "" : bodyText(source, call);
      const uses = orderIdUses(text);
      if (!helper && uses.length === 0) continue;
      const relative = file.slice(root.length + 1);
      const fallbacks = fallbackCalls(text);
      const provenanceOf = uses.map((use) => ({ use, ...provenance(source, call.line, rowOf(use)) }));
      // Every branch has to print the number on its own; one branch printing it is how half the
      // readers of a notice end up with the fragment while the body reads as fixed.
      const branches = bodyBranches(source, call, text);
      bodies.push({
        file: relative,
        line: call.line,
        helper,
        uses,
        fallbacks,
        text: text.replace(/\s+/g, " ").slice(0, 160),
        resolved:
          branches.every((branch) => printsTheNumber(branch)) &&
          fallbacks.length === 0 &&
          readsTheNumber(uses, provenanceOf, text),
        branches: branches.length,
        provenance: provenanceOf,
      });
    }
  }
  return bodies;
};

/**
 * The register check: every open body is registered, and every entry still matches one body.
 *
 * Two bodies in one file can print the same sentence - orders.ts writes the delivery-dispute
 * notice once and sends it to two readers - so an entry carries an `occurrence` and claims the
 * nth open body in its file that its match selects. Fixing one of them leaves the other entry
 * with nothing to claim, which is a stale entry: the register is forced to shrink as the bodies
 * are fixed, rather than keeping a line that no longer describes the tree.
 */
const verify = (bodies, entries) => {
  const open = bodies.filter((body) => !body.resolved);
  const findings = [];
  const claimed = new Set();

  for (const entry of entries) {
    const candidates = open.filter((body) => body.file === entry.file && body.text.includes(entry.match));
    const picked = candidates[entry.occurrence ? entry.occurrence - 1 : 0];
    if (!picked) {
      findings.push(
        `STALE ENTRY ${entry.file} "${entry.match.slice(0, 60)}": ${candidates.length} open body(ies) match and the entry claims number ${entry.occurrence ?? 1}`,
      );
      continue;
    }
    const key = `${picked.file}:${picked.line}`;
    if (claimed.has(key)) {
      findings.push(`AMBIGUOUS ENTRY ${entry.file} "${entry.match.slice(0, 60)}" claims ${key}, which another entry already claims`);
      continue;
    }
    claimed.add(key);
  }

  for (const body of open) {
    const key = `${body.file}:${body.line}`;
    if (claimed.has(key)) continue;
    findings.push(`NOT IN THE REGISTER ${key} ${body.uses.join(", ") || `${body.helper}()`}: ${body.text}`);
  }

  return findings;
};

module.exports = {
  notificationCalls,
  bodyText,
  shorthandBody,
  helperOf,
  fallbackCalls,
  orderIdUses,
  printsTheNumber,
  readsTheNumber,
  rowOf,
  provenance,
  scan,
  verify,
  ORDER_HELPERS,
};
