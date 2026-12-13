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

/** The text a body really prints: a literal, or the `const` it names in the same file. */
const bodyText = (source, call) => {
  const raw = call.message ?? "";
  const named = /^([A-Za-z_$][\w$]*)\s*,/.exec(raw);
  if (named) {
    const at = declarationOf(source, call, named[1]);
    if (at !== null && at >= 0) return source.slice(at, at + 800);
  }
  return raw;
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

/** The order identifiers a piece of body text uses. */
const orderIdUses = (text) => {
  const uses = new Set();
  for (const match of text.matchAll(/\$\{\s*([A-Za-z_$][\w$]*)(?:\.(?:id|orderId))?\s*\}/g)) {
    const name = match[1];
    if (/^(order|orderId|ref|refundedOrder|orderCase|row|existingOrder|freshOrders)$/.test(name)) uses.add(name);
  }
  for (const match of text.matchAll(/\borderRef\(\s*([A-Za-z_$][\w$.]*)/g)) uses.add(`orderRef:${match[1]}`);
  // The row-taking form. A body that prints the number this way is finished, and it still
  // names an order - without this the count drops the moment the body is fixed.
  for (const match of text.matchAll(/\borderReferenceOf\(\s*([A-Za-z_$][\w$.]*)/g)) uses.add(`orderReferenceOf:${match[1]}`);
  return [...uses];
};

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

/** Where `variable` comes from, inside the same function: a prisma read, a loop, a parameter. */
const provenance = (source, line, variable) => {
  const lines = source.split("\n");
  const from = Math.min(lines.length - 1, line - 1);
  for (let i = from; i >= 0; i--) {
    const text = lines[i];
    if (new RegExp(`(?:const|let)\\s+${variable}\\b\\s*(?::[^=]+)?=`).test(text)) {
      const read = lines.slice(i, i + 12).join(" ");
      const isRead = /\.orders\.find(?:Many|Unique|First)\(/.test(read);
      return {
        kind: isRead ? "prisma-read" : "assignment",
        at: i + 1,
        read: read.replace(/\s+/g, " ").slice(0, 200),
        orderNumber: /orderNumber/.test(read),
        select: /select:\s*\{/.test(read),
      };
    }
    const loop = new RegExp(`for\\s*\\(\\s*const\\s+${variable}\\s+of\\s+([A-Za-z_$][\\w$]*)`).exec(text);
    if (loop) {
      const inner = provenance(source, i + 1, loop[1]);
      return { kind: "loop", at: i + 1, over: loop[1], ...inner, read: `for (const ${variable} of ${loop[1]}) -> ${inner.read ?? ""}` };
    }
    if (new RegExp(`^\\s*(?:export\\s+)?const\\s+[A-Za-z_$][\\w$]*\\s*=`).test(text) && i < from - 120) break;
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
      bodies.push({
        file: relative,
        line: call.line,
        helper,
        uses,
        fallbacks,
        text: text.replace(/\s+/g, " ").slice(0, 160),
        resolved: printsTheNumber(text) && fallbacks.length === 0,
        provenance: uses.map((use) => ({
          use,
          ...provenance(source, call.line, use.replace(/^orderRef:/, "")),
        })),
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
  provenance,
  scan,
  verify,
  ORDER_HELPERS,
};
