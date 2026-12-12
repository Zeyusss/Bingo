// Every order the code creates carries a number.
//
// The column is nullable, because every row written before it existed has none and a required
// column cannot be added to a collection that already holds orders. So the schema cannot make
// "an order without a number" impossible, and the unique index only makes a DUPLICATE
// impossible. What closes the gap is that there is one create site in the application and it
// supplies a number. This spec is what keeps that true: it reads the source and fails when an
// `orders.create` appears without one.
//
// It reads the VALUE, not the field name. The first version of this scan tested
// `/\borderNumber\s*:/` anywhere inside the call, so `orderNumber: undefined` satisfied it - a
// row with no number passed the guard that exists to forbid one, and the blindness proof only
// looked at a create with no `orderNumber` line at all. A name is not a value: the scan now
// takes the text of the value, refuses the placeholders (`undefined`, `null`, an empty string)
// and requires the allocator's own result, either called here or read into a variable this
// file binds from `allocateOrderNumbers`.
//
// It fails on its own blindness too, which is the lesson of the gate that scanned nothing and
// exited 0: a scan that finds no create site is a failure here, not a pass, and the scanner is
// exercised against a good and several bad fixtures so a change that breaks the scanner reds
// the suite rather than quietly approving every file.
import fs from "node:fs";
import path from "node:path";

const ROOT = path.join(__dirname, "..", "..");

// The calls that write an order row. `upsert` can create one, so it is included: a create
// hidden inside an upsert is the same order with no number.
const CREATE_CALL = /\.orders\.(create|createMany|upsert)\s*\(/g;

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

/**
 * The text of the `orderNumber` value inside one create call, or null when the field is absent.
 *
 * The value runs to the comma or closing brace that ends it at this level, so
 * `orderNumber: undefined` and `orderNumber: orderNumbers[shopIndex]` are two different answers
 * rather than one.
 */
const orderNumberValue = (call: string): string | null => {
  const match = /\borderNumber\s*:\s*/.exec(call);
  if (!match) return null;
  const start = (match.index ?? 0) + match[0].length;
  let depth = 0;
  for (let index = start; index < call.length; index++) {
    const char = call[index];
    if (char === "(" || char === "{" || char === "[") depth += 1;
    else if (char === ")" || char === "}" || char === "]") {
      if (depth === 0) return call.slice(start, index).trim();
      depth -= 1;
    } else if (char === "," && depth === 0) {
      return call.slice(start, index).trim();
    }
  }
  return call.slice(start).trim();
};

// Values that satisfy a "the field is named" test and write a row nobody can read out.
const PLACEHOLDER = /^(?:undefined|null|""|''|``)$/;

/** Names this file binds to the allocator's result, which is the only source of a number. */
const allocatorBindings = (source: string): Set<string> => {
  const names = new Set<string>();
  for (const match of source.matchAll(
    /(?:const|let)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:await\s+)?allocateOrderNumbers\s*\(/g,
  )) {
    names.add(match[1]);
  }
  return names;
};

type Site = {
  file: string;
  line: number;
  call: string;
  suppliesNumber: boolean;
  why: string;
};

const scan = (file: string, source: string): Site[] => {
  const sites: Site[] = [];
  const bound = allocatorBindings(source);
  for (const match of source.matchAll(CREATE_CALL)) {
    const open = (match.index ?? 0) + match[0].length - 1;
    const text = callText(source, open);
    const value = orderNumberValue(text);
    const root = value ? /^([A-Za-z_$][\w$]*)/.exec(value)?.[1] ?? "" : "";
    // A number comes from the allocator: called here, or read into a variable this file binds
    // from it. Nothing else counts - a literal, a placeholder, or a variable the scan cannot
    // follow is a value nobody proved.
    const suppliesNumber = Boolean(
      value &&
        !PLACEHOLDER.test(value) &&
        (/\ballocateOrderNumbers\s*\(/.test(value) || (root !== "" && bound.has(root))),
    );
    sites.push({
      file,
      line: source.slice(0, match.index ?? 0).split("\n").length,
      call: match[0].replace(/\s*\($/, ""),
      suppliesNumber,
      why: value === null ? "has no orderNumber" : `writes orderNumber: ${value}`,
    });
  }
  return sites;
};

const sourceFiles = (dir: string, found: string[] = []): string[] => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules" || entry.name === ".next" || entry.name === "dist") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) sourceFiles(full, found);
    else if (/\.(ts|tsx|mts|cts)$/.test(entry.name) && !/\.spec\.(ts|tsx)$/.test(entry.name)) {
      found.push(full);
    }
  }
  return found;
};

const scanTree = (root: string): Site[] =>
  sourceFiles(root).flatMap((file) => scan(path.relative(root, file), fs.readFileSync(file, "utf8")));

describe("the scanner itself", () => {
  // The gate that scans nothing passes everything. These fixtures are what stops this one
  // from becoming that: a known-good call must be read as good, and a known-bad call must be
  // read as bad - including the placeholder that defeated the first version of this scan.
  it("passes a create that supplies the allocator's result", () => {
    const sites = scan(
      "sample.ts",
      `const orderNumbers = await allocateOrderNumbers(tx, 1);
       const placed = await tx.orders.create({
         data: { userId, shopId, orderNumber: orderNumbers[shopIndex], total },
       });`,
    );
    expect(sites).toHaveLength(1);
    expect(sites[0].suppliesNumber).toBe(true);
  });

  it("passes a create that calls the allocator in the field itself", () => {
    const sites = scan(
      "sample.ts",
      `const placed = await tx.orders.create({
         data: { userId, shopId, orderNumber: (await allocateOrderNumbers(tx, 1))[0], total },
       });`,
    );
    expect(sites[0].suppliesNumber).toBe(true);
  });

  it("reds a create that stopped supplying one", () => {
    const sites = scan(
      "sample.ts",
      `const placed = await tx.orders.create({
         data: { userId, shopId, total },
       });`,
    );
    expect(sites).toHaveLength(1);
    expect(sites[0].suppliesNumber).toBe(false);
  });

  it("reds a placeholder, which names the field and writes no number", () => {
    // The exact change the reviewer made to the one create site: the old scan stayed 5 of 5
    // green over a row that would have carried no number.
    for (const value of ["undefined", "null", '""', "''"]) {
      const sites = scan(
        "sample.ts",
        `const orderNumbers = await allocateOrderNumbers(tx, 1);
         const placed = await tx.orders.create({
           data: { userId, shopId, orderNumber: ${value}, total },
         });`,
      );
      expect(sites[0].suppliesNumber).toBe(false);
    }
  });

  it("reds a variable the scan cannot follow to the allocator", () => {
    const sites = scan(
      "sample.ts",
      `const orderNumber = "ORD-1042";
       const placed = await tx.orders.create({ data: { userId, shopId, orderNumber } });`,
    );
    expect(sites[0].suppliesNumber).toBe(false);
  });

  it("reads a number written outside the call as not supplied by it", () => {
    const sites = scan(
      "sample.ts",
      `const orderNumber = allocate();
       const placed = await tx.orders.create({ data: { userId, shopId, total } });`,
    );
    expect(sites[0].suppliesNumber).toBe(false);
  });

  it("sees a create hidden inside an upsert", () => {
    const sites = scan("sample.ts", `await prisma.orders.upsert({ where: { id }, create: { userId } });`);
    expect(sites).toHaveLength(1);
    expect(sites[0].suppliesNumber).toBe(false);
  });
});

describe("the tree", () => {
  it("creates every order with a number", () => {
    // The application's own write paths. A fixture that inserts a row straight through prisma
    // is out of scope on purpose: it is exactly the case the schema cannot refuse, and the
    // screens fall back to the six-character fragment for it.
    const sites = [path.join(ROOT, "apps"), path.join(ROOT, "packages")].flatMap((dir) =>
      scanTree(dir).map((site) => ({ ...site, file: path.relative(ROOT, path.join(dir, site.file)) })),
    );
    // The blindness check: no site found is a failure, not a pass. The app has one create
    // path today (controllers/order/payment.ts, placeOrders) and a scan that finds nothing
    // means the scanner or the layout changed, not that the rule stopped mattering.
    expect(sites.length).toBeGreaterThan(0);
    const offenders = sites.filter((site) => !site.suppliesNumber);
    expect(
      offenders.map((site) => `${site.file}:${site.line} ${site.call} ${site.why}`),
    ).toEqual([]);
  });
});
