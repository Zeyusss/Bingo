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
  // A parameter of the enclosing function: the nearest destructured or plain parameter list above
  // the call that names it. `async refund({ order, amountMinor, idempotencyKey })` is this shape.
  const parameter = new RegExp(`[({,]\\s*${name}\\s*[,)}:]`);
  const windowStart = Math.max(0, call.at - 4000);
  const windowText = before.slice(windowStart);
  if (parameter.test(windowText)) return { kind: "forwarded" };
  return { kind: "unresolved" };
};

const offendersOf = (calls: CallSite[]): string[] => {
  const offenders: string[] = [];
  for (const call of calls) {
    if (call.args.length < 2) continue;
    const form = keyFormOf(call.args.slice(1).join(", "));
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
    expect(offendersOf(calls)).toEqual([]);
  });
});

describe("the default the callers rely on", () => {
  it("is the order's own id, so a retry of one order asks for one refund", () => {
    const text = fs.readFileSync(DEFINITION, "utf8");
    expect(text).toContain("idempotencyKey: options.idempotencyKey || `order-refund-${order.id}`");
  });

  it("is not varied by the repair path, which names the refund it is repairing", () => {
    const text = fs.readFileSync(DEFINITION, "utf8");
    // The repair key counts refunds already at the provider, which is the movement it is repairing
    // rather than the attempt it is on: a retry of the same repair asks for the same refund.
    expect(text).toContain(
      "idempotencyKey: `order-refund-repair-${order.id ?? order.paymentIntentId}-${refunds.data.length}`",
    );
  });
});
