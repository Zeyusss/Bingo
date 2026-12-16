/**
 * Every refund the service sends must carry a key that is stable for the movement it sends.
 *
 * `processRefund` supplies one: `options.idempotencyKey || \`order-refund-${order.id}\``
 * (processRefund.ts:325). Two doors reaching `create()` on one order inside the window therefore
 * send the same key and the provider answers with the first refund instead of issuing a second.
 * That is what protects the money - not the `refundAlreadyIssued` list check, which can answer
 * "not-issued" for a refund that is still in flight and is documented as doing so.
 *
 * The guarantee is lost the moment a caller supplies its own key, and it is lost silently: the code
 * still reads as idempotent, the tests still pass, and only a concurrent second send finds out. So
 * this spec reads every `processRefund(...)` call in the tree and holds each one to one of two
 * shapes - the default (no key property), or a key derived from the order or the case and nothing
 * else.
 *
 * Two shapes a scan of this kind gets wrong, and both are refused rather than waved through:
 *
 * - **Shorthand.** `{ amountMinor, idempotencyKey }` is the form the provider wrapper uses today.
 *   A scan that looks for `idempotencyKey:` reads it as no key at all and passes whatever the
 *   wrapper was handed - which is the one path where a caller-supplied key can reach the provider.
 *   So a shorthand is resolved to its binding: a parameter is a forwarded key (checked at the
 *   wrapper's own callers, below), and a local assignment is checked like any other value.
 * - **Spread.** `{ ...options }` hides the key from any static read. It is refused by name.
 *
 * The value runs to the end of its property - the depth-0 comma or the closing brace of the options
 * argument - not to the end of the argument: a slice to the end reads `{ idempotencyKey: refundKey,
 * amountMinor }` as the key `refundKey, amountMinor` and reds a call that is correct.
 */
import fs from "fs";
import path from "path";

const ROOT = path.resolve(__dirname, "../..");
const SCAN_ROOTS = ["apps", "packages"];
const DEFINITION = path.join(ROOT, "apps/order-service/src/utils/processRefund.ts");

const sourceFiles = (dir: string, out: string[] = []): string[] => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".next") continue;
      sourceFiles(full, out);
    } else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) {
      out.push(full);
    }
  }
  return out;
};

/** The text between the parens of the call that starts at `open`, and the index just past it. */
const balanced = (text: string, open: number): { body: string; end: number } => {
  let depth = 0;
  for (let i = open; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0) return { body: text.slice(open + 1, i), end: i + 1 };
    }
  }
  throw new Error(`unbalanced call at ${open}`);
};

/** Split at the commas that sit at depth 0 of the given text. */
const splitTopLevel = (body: string, openChar: string, closeChar: string): string[] => {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch === "(" || ch === "{" || ch === "[") depth += 1;
    else if (ch === ")" || ch === "}" || ch === "]") depth -= 1;
    else if (ch === "," && depth === 0) {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(body.slice(start));
  void openChar;
  void closeChar;
  return parts.map((p) => p.trim()).filter((p) => p.length > 0);
};

type KeyForm =
  | { kind: "none" }
  | { kind: "value"; value: string }
  | { kind: "shorthand"; name: string }
  | { kind: "spread"; value: string };

/** What the options argument says about the key, property by property. */
const keyFormOf = (optionsArg: string): KeyForm => {
  const trimmed = optionsArg.trim();
  const inner =
    trimmed.startsWith("{") && trimmed.endsWith("}")
      ? trimmed.slice(1, -1)
      : trimmed;
  for (const property of splitTopLevel(inner, "{", "}")) {
    if (property.startsWith("...")) return { kind: "spread", value: property };
    const colon = /^idempotencyKey\s*:/.exec(property);
    if (colon) return { kind: "value", value: property.slice(colon[0].length).trim() };
    if (/^idempotencyKey$/.test(property)) return { kind: "shorthand", name: "idempotencyKey" };
  }
  return { kind: "none" };
};

type CallSite = { file: string; line: number; args: string[]; text: string; at: number };

const callsOf = (needle: RegExp, skipDefinition: boolean): CallSite[] => {
  const calls: CallSite[] = [];
  for (const root of SCAN_ROOTS) {
    for (const file of sourceFiles(path.join(ROOT, root))) {
      if (skipDefinition && file === DEFINITION) continue;
      const text = fs.readFileSync(file, "utf8");
      const pattern = new RegExp(needle.source, "g");
      let match: RegExpExecArray | null;
      while ((match = pattern.exec(text)) !== null) {
        const before = text.slice(Math.max(0, match.index - 20), match.index);
        if (/=\s*$|typeof\s+$/.test(before)) continue;
        const open = text.indexOf("(", match.index);
        const { body } = balanced(text, open);
        calls.push({
          file: path.relative(ROOT, file),
          line: text.slice(0, match.index).split("\n").length,
          args: splitTopLevel(body, "(", ")"),
          text,
          at: match.index,
        });
      }
    }
  }
  return calls;
};

/**
 * A key that is derived from the movement and nothing else: the case's own refund key, which is
 * `caseRefundKey(caseId, generation)` and is the same on every retry of one decision, or the
 * order-derived default when no key is passed at all.
 */
const ALLOWED_KEY_VALUES = [/^refundKey$/, /^caseRefundKey\(/];

/** Anything that would make two sends of one movement carry different keys. */
const PER_ATTEMPT = [
  /Date\.now\(/,
  /new Date\(/,
  /Math\.random\(/,
  /randomUUID/,
  /attempt/i,
  /[Tt]imeStamp/,
];

/**
 * What a shorthand binding is: a parameter means the key was handed to this function and is checked
 * at its callers; a local assignment is a value like any other and is checked here; anything the
 * scan cannot find is refused rather than assumed absent.
 */
/**
 * The parameter list of the block that actually encloses the call, or null when there is none.
 *
 * The braces are counted from the start of the file to find the innermost block containing the call,
 * then the `(` immediately before that block's `{` is its parameter list. That is scope rather than
 * proximity: the earlier version looked for the name anywhere in the 4000 characters above the call,
 * which is a guess - a wrapper whose own parameter carried a per-attempt default read as forwarded.
 */
const enclosingParameterList = (text: string, at: number): string | null => {
  // Every block the call sits inside, innermost last. A `try {` or an `if {` has no parameter list,
  // so the search walks outward to the first block that is a function body - otherwise a call inside
  // a try block in a wrapper would read as having no enclosing function at all.
  const open: number[] = [];
  for (let i = 0; i < at; i += 1) {
    if (text[i] === "{") open.push(i);
    else if (text[i] === "}") open.pop();
  }
  for (let k = open.length - 1; k >= 0; k -= 1) {
    let i = open[k] - 1;
    while (i >= 0 && /\s/.test(text[i])) i -= 1;
    if (text[i] !== ")") continue;
    let parenDepth = 0;
    for (let j = i; j >= 0; j -= 1) {
      if (text[j] === ")") parenDepth += 1;
      else if (text[j] === "(") {
        parenDepth -= 1;
        if (parenDepth === 0) return text.slice(j + 1, i);
      }
    }
  }
  return null;
};

const resolveShorthand = (
  call: CallSite,
  name: string,
): { kind: "forwarded" } | { kind: "value"; value: string } | { kind: "unresolved" } => {
  const before = call.text.slice(0, call.at);
  const assignment = new RegExp(
    `(?:const|let|var)\\s+${name}\\s*=\\s*([^;\\n]+)|(?<![=!<>])\\b${name}\\s*=\\s*([^;\\n]+)`,
    "g",
  );
  let found: { value: string; index: number } | null = null;
  let m: RegExpExecArray | null;
  while ((m = assignment.exec(before)) !== null) {
    // `===`, `=>` and comparisons are not assignments; the lookbehind covers most, this covers `=>`.
    if (/^\s*>/.test(before.slice(m.index + m[0].indexOf("=") + 1))) continue;
    found = { value: (m[1] ?? m[2] ?? "").trim(), index: m.index };
  }
  if (found) return { kind: "value", value: found.value };
  // A parameter of the enclosing function, read from that function's own parameter list rather than
  // from the text above the call. A parameter with a default is not a forward: the default is the key
  // this function sends whenever its caller omits one, so it is checked like any other value.
  const parameters = enclosingParameterList(call.text, call.at);
  if (parameters !== null) {
    const withDefault = new RegExp(`[({,]\\s*${name}\\s*=\\s*([^,})]+)`).exec(parameters);
    if (withDefault) return { kind: "value", value: withDefault[1].trim() };
    const bare = new RegExp(`[({,]\\s*${name}\\s*(?=[,})=])`);
    if (bare.test(parameters)) return { kind: "forwarded" };
  }
  return { kind: "unresolved" };
};

/**
 * The offenders in a set of calls. `optionsIsFirst` is for the provider wrapper, whose options are
 * its only argument - `refund({ order, amountMinor, idempotencyKey })`. Without it the arity guard
 * below skipped every provider call before the key was looked at, so that block could not fail.
 */
const offendersOf = (calls: CallSite[], optionsIsFirst = false): string[] => {
  const offenders: string[] = [];
  for (const call of calls) {
    const optionsAt = optionsIsFirst ? 0 : 1;
    if (call.args.length <= optionsAt) continue;
    const form = keyFormOf(call.args.slice(optionsAt).join(", "));
    const where = `${call.file}:${call.line}`;
    if (form.kind === "none") continue;
    if (form.kind === "spread") {
      offenders.push(`${where} spreads the options, so the scan cannot see the key (${form.value})`);
      continue;
    }
    const value = form.kind === "value" ? form.value : null;
    if (form.kind === "shorthand") {
      const resolved = resolveShorthand(call, form.name);
      if (resolved.kind === "unresolved") {
        offenders.push(`${where} passes a shorthand ${form.name} this scan cannot resolve`);
        continue;
      }
      if (resolved.kind === "forwarded") continue; // checked at the wrapper's own callers
      if (!ALLOWED_KEY_VALUES.some((allowed) => allowed.test(resolved.value))) {
        offenders.push(`${where} passes idempotencyKey ${resolved.value} through a shorthand`);
      }
      if (PER_ATTEMPT.some((bad) => bad.test(resolved.value))) {
        offenders.push(`${where} passes idempotencyKey ${resolved.value} through a shorthand`);
      }
      continue;
    }
    if (value === null) continue;
    if (
      !ALLOWED_KEY_VALUES.some((allowed) => allowed.test(value)) ||
      PER_ATTEMPT.some((bad) => bad.test(value))
    ) {
      offenders.push(`${where} passes idempotencyKey ${value}`);
    }
  }
  return offenders;
};

const processRefundCalls = () => callsOf(/processRefund\s*\(/, true);
const providerRefundCalls = () => callsOf(/\.refund\(\{/, false);

describe("every processRefund call", () => {
  const calls = processRefundCalls();

  it("is found at all, so the scan cannot pass by finding nothing", () => {
    expect(calls.length).toBeGreaterThanOrEqual(6);
    const files = new Set(calls.map((c) => c.file));
    expect(files.has("apps/order-service/src/controllers/order/orders.ts")).toBe(true);
    expect(files.has("apps/order-service/src/controllers/order/shared.ts")).toBe(true);
    expect(files.has("apps/order-service/src/utils/payment-provider.ts")).toBe(true);
    expect(files.has("apps/order-service/src/utils/settle-pending-refund.ts")).toBe(true);
  });

  it("either passes no key, or a key derived from the order or the case", () => {
    expect(offendersOf(calls)).toEqual([]);
  });

  it("reads the shorthand at the provider wrapper as a forwarded key, not as no key", () => {
    // The one call site that forwards a caller's key, in the form that made a colon-only scan pass
    // it. Naming it here means a change to that call's shape is a visible edit to this spec.
    const wrapper = calls.filter((c) => c.file === "apps/order-service/src/utils/payment-provider.ts");
    expect(wrapper.length).toBe(1);
    const form = keyFormOf(wrapper[0].args.slice(1).join(", "));
    expect(form).toEqual({ kind: "shorthand", name: "idempotencyKey" });
  });
});

describe("the wrapper's own callers", () => {
  const calls = providerRefundCalls();

  it("are found, so the forwarded key is checked somewhere", () => {
    expect(calls.length).toBeGreaterThanOrEqual(1);
    expect(calls.some((c) => c.file === "apps/order-service/src/utils/case-decision.ts")).toBe(true);
  });

  it("pass a key the scan can see, derived from the order or the case", () => {
    expect(offendersOf(calls, true)).toEqual([]);
  });

  it("would red a per-attempt key at the case decision, which the arity guard used to skip", () => {
    // The reviewer's mutation, as a case: the provider call has one argument, so before this the
    // loop `continue`d before the key was ever read and the block could not fail.
    const site: CallSite = {
      file: "apps/order-service/src/utils/case-decision.ts",
      line: 1938,
      text: "lookup.provider.refund({ order, amountMinor, idempotencyKey: `retry-${Date.now()}` })",
      at: 0,
      args: ["{ order, amountMinor, idempotencyKey: `retry-${Date.now()}` }"],
    };
    expect(offendersOf([site], true)).toEqual([
      "apps/order-service/src/utils/case-decision.ts:1938 passes idempotencyKey `retry-${Date.now()}`",
    ]);
  });

  it("would red a spread at the case decision, which the header says is refused by name", () => {
    const site: CallSite = {
      file: "apps/order-service/src/utils/case-decision.ts",
      line: 1938,
      text: "lookup.provider.refund({ ...options })",
      at: 0,
      args: ["{ ...options }"],
    };
    expect(offendersOf([site], true)).toEqual([
      "apps/order-service/src/utils/case-decision.ts:1938 spreads the options, so the scan cannot see the key (...options)",
    ]);
  });
});

describe("the shapes this scan refuses on purpose", () => {
  it("refuses a key forwarded from an outer parameter through an arrow block", () => {
    // The known limit, stated as a decision rather than left in a message. A call sitting in an arrow
    // body has the arrow's parameter list as its enclosing scope, and the walk does not attribute a
    // key to the function that produced the arrow, so this shape cannot be established - and an
    // unestablished key is refused, never assumed safe.
    //
    // It is a legitimate forward, so the refusal costs a red on correct code. That is the trade the
    // scan makes deliberately: the other direction is a green on a per-attempt key, and that is the
    // one that pays a buyer twice. If someone widens the walk to make this pass, they have to add the
    // real attribution with it - and this case is where they will find out that they must.
    const text = [
      "export const outer = (idempotencyKey: string, rows: Row[]) =>",
      "  rows.map((row) => {",
      "    return processRefund(row, { idempotencyKey });",
      "  });",
    ].join("\n");
    const at = text.indexOf("processRefund(");
    const site: CallSite = {
      file: "apps/order-service/src/utils/example.ts",
      line: 3,
      text,
      at,
      args: ["row", "{ idempotencyKey }"],
    };
    expect(offendersOf([site])).toEqual([
      "apps/order-service/src/utils/example.ts:3 passes a shorthand idempotencyKey this scan cannot resolve",
    ]);
  });
});

describe("the default the callers rely on", () => {
  it("is the order's own id, so a retry of one order asks for one refund", () => {
    const text = fs.readFileSync(DEFINITION, "utf8");
    expect(text).toContain("idempotencyKey: options.idempotencyKey || refundPromiseKey(order.id, order.paymentIntentId, amount ?? 0, 0)");
  });

  it("is the only key the module derives, now that the repair send is deleted", () => {
    const text = fs.readFileSync(DEFINITION, "utf8");
    // The repair block had a second key of its own, and it carried the attempt count, so no two
    // repairs were ever the same request. The block is gone rather than gated: the sweep sends
    // under this key on its own backoff, which is the retry that was wanted all along.
    expect(text).not.toContain("order-refund-repair-");
    expect(text).toContain("idempotencyKey: options.idempotencyKey || refundPromiseKey(order.id, order.paymentIntentId, amount ?? 0, 0)");
  });
});
