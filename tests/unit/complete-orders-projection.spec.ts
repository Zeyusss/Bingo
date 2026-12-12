// Every row handed to completeOrders carries its short number.
//
// completeOrders names the order in the buyer's "Order Placed Successfully" notification from
// `orderNumberOf(orders[0])` (controllers/order/shared.ts), and falls back to the 24-character
// id for a row that carries no number. That fallback is for a row written before the column
// existed, or one a fixture inserted - not for a projection. A caller that reads the order with
// `select` instead of `include` hands completion a row with no `orderNumber`, and the buyer is
// told a hex id on that path while every screen shows ORD-1042.
//
// Prisma's `include` returns every scalar field and `select` returns only what it names, so the
// property this file pins is a property of each read: the read that feeds completion must use
// `include` and must not narrow the row with a `select`. The register below names each of the
// five callers, the read it feeds completion from, and the function it lives in, so a sixth call
// site cannot appear without somebody adding it here and answering the same question.
//
// The register is checked in both directions, the way the count guard's allow-list is: an entry
// whose caller or read is gone fails, and a call site no entry names fails. The reader is
// exercised against a good and a bad fixture first, so a reader that stopped reading would red
// this suite instead of approving every file.
import fs from "node:fs";
import path from "node:path";

const ROOT = path.join(__dirname, "..", "..");
const ORDER_SERVICE = path.join(ROOT, "apps/order-service/src");

/** The text of one call, from its opening bracket to the matching close. */
const callText = (source: string, openIndex: number): string => {
  let depth = 0;
  for (let index = openIndex; index < source.length; index++) {
    const char = source[index];
    if (char === "(" || char === "{" || char === "[") depth += 1;
    else if (char === ")" || char === "}" || char === "]") {
      depth -= 1;
      if (depth === 0) return source.slice(openIndex, index + 1);
    }
  }
  return source.slice(openIndex);
};

type ReadShape = { found: boolean; include: boolean; select: boolean };

/** The `{ ... }` argument of a call, from its opening bracket. */
const objectAt = (source: string, openIndex: number): string => {
  let depth = 0;
  for (let index = openIndex; index < source.length; index++) {
    const char = source[index];
    if (char === "{" || char === "(" || char === "[") depth += 1;
    else if (char === "}" || char === ")" || char === "]") {
      depth -= 1;
      if (depth === 0) return source.slice(openIndex, index + 1);
    }
  }
  return source.slice(openIndex);
};

/**
 * The keys of the options object at its own level. Nested objects are skipped: `include` itself
 * often contains a `select` (`shop: { select: { sellerId: true } }`), and reading that as the
 * caller's select would red a correct read.
 */
const topLevelKeys = (object: string): Set<string> => {
  const keys = new Set<string>();
  let depth = 0;
  let start = 1;
  const flush = (end: number) => {
    const entry = object.slice(start, end);
    const key = /^\s*([A-Za-z_$][\w$]*)\s*:/.exec(entry)?.[1];
    if (key) keys.add(key);
  };
  for (let index = 1; index < object.length - 1; index++) {
    const char = object[index];
    if (char === "{" || char === "(" || char === "[") depth += 1;
    else if (char === "}" || char === ")" || char === "]") depth -= 1;
    else if (char === "," && depth === 0) {
      flush(index);
      start = index + 1;
    }
  }
  flush(object.length - 1);
  return keys;
};

const shapeOf = (callOrObject: string): ReadShape => {
  // Handed a whole call the options object is its first brace.
  const open = callOrObject.indexOf(String.fromCharCode(123));
  const keys = topLevelKeys(open >= 0 ? objectAt(callOrObject, open) : callOrObject);
  return { found: true, include: keys.has("include"), select: keys.has("select") };
};

/** The shape of `const <variable> = await <client>.orders.find*(` in this source, if any. */
const readShape = (source: string, variable: string): ReadShape => {
  const call = new RegExp(
    `(?:const|let)\\s+${variable}\\s*(?::[^=]+)?=\\s*(?:await\\s+)?(?:prisma|tx|db|client)\\.orders\\.find(?:Many|Unique|First)\\s*\\(`,
  ).exec(source);
  if (!call) return { found: false, include: false, select: false };
  return shapeOf(objectAt(source, (call.index ?? 0) + call[0].length - 1));
};

/** The body of a top-level function, exported or not, up to the next one. */
const bodyOf = (source: string, fn: string): string | null => {
  const at = new RegExp(`(?:export\\s+)?const\\s+${fn}\\s*[=:]`).exec(source);
  if (!at) return null;
  const rest = source.slice(at.index);
  const next = /\n(?:export\s+)?const\s+[A-Za-z_$]/.exec(rest.slice(1));
  return next ? rest.slice(0, next.index + 1) : rest;
};

/** The first orders read inside a function body, whatever it is bound to. */
const firstReadShape = (body: string): ReadShape => {
  const call = /(?:prisma|tx|db|client)\.orders\.find(?:Many|Unique|First)\s*\(/.exec(body);
  if (!call) return { found: false, include: false, select: false };
  return shapeOf(objectAt(body, (call.index ?? 0) + call[0].length - 1));
};

type Site = { file: string; fn: string; variable: string };

const sites: Site[] = [];
for (const file of fs.readdirSync(ORDER_SERVICE, { recursive: true, encoding: 'utf8' })) {
  if (!file.endsWith('.ts')) continue;
  const full = path.join(ORDER_SERVICE, file);
  const source = fs.readFileSync(full, 'utf8');
  if (!source.includes('completeOrders(')) continue;
  for (const match of source.matchAll(/completeOrders\s*\(/g)) {
    // The definition itself is not a call site.
    if (/export const\s+$/.test(source.slice(0, match.index ?? 0))) continue;
    const arg = callText(source, (match.index ?? 0) + match[0].length - 1)
      .slice(1)
      .split(',')[0]
      .trim();
    const variable =
      /^\[\s*([A-Za-z_$][\w$]*)\s*\]$/.exec(arg)?.[1] ?? /^([A-Za-z_$][\w$]*)$/.exec(arg)?.[1] ?? arg;
    sites.push({ file: path.relative(ROOT, full), fn: '', variable });
  }
}

// The five callers, and where each one's row is read. `via` names the read when the caller does
// not perform it itself: an array filled from a loop, or a row handed in as a parameter.
const REGISTER: {
  file: string;
  fn: string;
  variable: string;
  via?: { file: string; fn: string; variable?: string };
}[] = [
  {
    file: "apps/order-service/src/controllers/order/orders.ts",
    fn: "createOrder",
    variable: "completableOrders",
    via: { file: "apps/order-service/src/controllers/order/orders.ts", fn: "createOrder", variable: "orders" },
  },
  { file: "apps/order-service/src/controllers/order/checkout.ts", fn: "confirmCashOnDelivery", variable: "orders" },
  { file: "apps/order-service/src/controllers/order/reconciliation.ts", fn: "clearReconciliation", variable: "order" },
  { file: "apps/order-service/src/utils/case-decision.ts", fn: "completeTheOrderTheCaseKept", variable: "fresh" },
  {
    file: "apps/order-service/src/controllers/order/reconciliation-work-items.ts",
    fn: "completeStampedOrder",
    variable: "order",
    via: { file: "apps/order-service/src/utils/order-expiry-decision.ts", fn: "readOrder" },
  },
];

describe("the reader", () => {
  it("sees an include, and is not fooled by a select nested inside it", () => {
    const options = objectAt("{ where: { id }, include: { items: true, shop: { select: { sellerId: true } } } }", 0);
    expect(shapeOf(options)).toEqual({ found: true, include: true, select: false });
  });

  it("sees a select that narrowed the row", () => {
    expect(shapeOf(objectAt("{ where: { id }, select: { id: true, shopId: true } }", 0))).toEqual({
      found: true,
      include: false,
      select: true,
    });
  });

  it("reports a read it cannot find rather than assuming the best", () => {
    expect(readShape("const order = await somethingElse();", "order")).toEqual({
      found: false,
      include: false,
      select: false,
    });
  });
});

describe("the completion callback", () => {
  it("hands completeOrders the row the decision read, not a narrower one", () => {
    // reconciliation-work-items.ts does not read the order itself: applyExpiryDecision reads it
    // and passes it to the completeOrder callback, which hands it straight to completeOrders.
    // The input is the thing no call site can show, so it is pinned here: the read that feeds
    // the callback carries every scalar, and the callback passes its parameter through untouched.
    const workItems = fs.readFileSync(
      path.join(ROOT, "apps/order-service/src/controllers/order/reconciliation-work-items.ts"),
      "utf8",
    );
    const callback = bodyOf(workItems, "completeStampedOrder") ?? "";
    expect(callback).toContain("completeOrders(");
    expect(callback).toContain("[order]");

    const decision = fs.readFileSync(
      path.join(ROOT, "apps/order-service/src/utils/order-expiry-decision.ts"),
      "utf8",
    );
    const read = firstReadShape(bodyOf(decision, "readOrder") ?? "");
    expect(read).toEqual({ found: true, include: true, select: false });
  });
});

describe("the tree", () => {
  it("feeds every completeOrders caller a row read with include and no select", () => {
    expect(sites.map((site) => `${site.file} ${site.variable}`).sort()).toEqual(
      REGISTER.map((entry) => `${entry.file} ${entry.variable}`).sort(),
    );

    const offenders: string[] = [];
    for (const entry of REGISTER) {
      const source = fs.readFileSync(path.join(ROOT, entry.file), "utf8");
      const body = bodyOf(source, entry.fn);
      if (!body) {
        offenders.push(`${entry.file}: no ${entry.fn}`);
        continue;
      }
      if (!body.includes("completeOrders(")) {
        offenders.push(`${entry.file}: ${entry.fn} no longer calls completeOrders`);
      }
      let shape: ReadShape;
      let where: string;
      if (entry.via) {
        const readSource = fs.readFileSync(path.join(ROOT, entry.via.file), "utf8");
        const readBody = bodyOf(readSource, entry.via.fn);
        if (!readBody) {
          offenders.push(`${entry.via.file}: no ${entry.via.fn}`);
          continue;
        }
        where = `${entry.via.file} ${entry.via.fn}`;
        shape = entry.via.variable ? readShape(readBody, entry.via.variable) : firstReadShape(readBody);
      } else {
        where = `${entry.file} ${entry.fn}`;
        shape = readShape(body, entry.variable);
      }
      if (!shape.found) {
        offenders.push(`${where}: cannot find the read for ${entry.via?.variable ?? entry.variable}`);
      } else if (!shape.include || shape.select) {
        offenders.push(
          `${where}: read with include=${shape.include} select=${shape.select}, so orderNumber may not reach completion`,
        );
      }
    }
    expect(offenders).toEqual([]);
  });
});
