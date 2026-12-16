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
 * shapes - the default (no second argument), or a second argument whose `idempotencyKey` is derived
 * from the order or the case and nothing else. A new caller that passes a per-attempt key - a
 * timestamp, a random, an attempt counter - reds here rather than at the provider.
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

/** The call's arguments split at the commas that sit at its own depth. */
const argsOf = (body: string): string[] => {
  const args: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch === "(" || ch === "{" || ch === "[") depth += 1;
    else if (ch === ")" || ch === "}" || ch === "]") depth -= 1;
    else if (ch === "," && depth === 0) {
      args.push(body.slice(start, i));
      start = i + 1;
    }
  }
  args.push(body.slice(start));
  return args.map((a) => a.trim()).filter((a) => a.length > 0);
};

type CallSite = { file: string; line: number; args: string[] };

const processRefundCalls = (): CallSite[] => {
  const calls: CallSite[] = [];
  for (const root of SCAN_ROOTS) {
    for (const file of sourceFiles(path.join(ROOT, root))) {
      if (file === DEFINITION) continue;
      const text = fs.readFileSync(file, "utf8");
      const pattern = /processRefund\s*\(/g;
      let match: RegExpExecArray | null;
      while ((match = pattern.exec(text)) !== null) {
        // A definition or a type reference is not a call: `processRefund = (`, `typeof processRefund`.
        const before = text.slice(Math.max(0, match.index - 20), match.index);
        if (/=\s*$|typeof\s+$/.test(before)) continue;
        const open = text.indexOf("(", match.index);
        const { body } = balanced(text, open);
        const line = text.slice(0, match.index).split("\n").length;
        calls.push({ file: path.relative(ROOT, file), line, args: argsOf(body) });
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
const PER_ATTEMPT = [/Date\.now\(/, /new Date\(/, /Math\.random\(/, /randomUUID/, /attempt/i, /\+\s*`?[a-zA-Z]*[Tt]ime/];

// The whole of what follows the field, to the end of the options argument. A capture that stopped
// at the first brace would cut a template literal short at its own interpolation - `${order.id}` -
// and a timestamp after it would go unseen, which is the exact shape this spec exists to refuse.
const keyOf = (options: string): string | null => {
  const at = options.search(/idempotencyKey\s*:/);
  if (at === -1) return null;
  return options
    .slice(at)
    .replace(/^idempotencyKey\s*:\s*/, "")
    .replace(/[}\s]+$/, "")
    .trim();
};

describe("every processRefund call", () => {
  const calls = processRefundCalls();

  it("is found at all, so the scan cannot pass by finding nothing", () => {
    expect(calls.length).toBeGreaterThanOrEqual(6);
    const files = new Set(calls.map((c) => c.file));
    // The order-level doors and the two wrappers that forward a caller's key.
    expect(files.has("apps/order-service/src/controllers/order/orders.ts")).toBe(true);
    expect(files.has("apps/order-service/src/controllers/order/shared.ts")).toBe(true);
    expect(files.has("apps/order-service/src/utils/payment-provider.ts")).toBe(true);
    expect(files.has("apps/order-service/src/utils/settle-pending-refund.ts")).toBe(true);
  });

  it("either passes no key, or a key derived from the order or the case", () => {
    const offenders: string[] = [];
    for (const call of calls) {
      if (call.args.length < 2) continue; // the default: `order-refund-${order.id}`
      const key = keyOf(call.args.slice(1).join(", "));
      if (key === null) continue; // options without a key also take the default
      if (!ALLOWED_KEY_VALUES.some((allowed) => allowed.test(key))) {
        offenders.push(`${call.file}:${call.line} passes idempotencyKey ${key}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("never passes a key that varies per attempt", () => {
    const offenders: string[] = [];
    for (const call of calls) {
      if (call.args.length < 2) continue;
      const key = keyOf(call.args.slice(1).join(", "));
      if (key === null) continue;
      if (PER_ATTEMPT.some((bad) => bad.test(key))) {
        offenders.push(`${call.file}:${call.line} passes idempotencyKey ${key}`);
      }
    }
    expect(offenders).toEqual([]);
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
    expect(text).toContain("idempotencyKey: `order-refund-repair-${order.id ?? order.paymentIntentId}-${refunds.data.length}`");
  });
});
