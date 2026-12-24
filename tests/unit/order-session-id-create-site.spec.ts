// Every order the code creates carries the session id the replay uses to tell a product row
// from a fixture.
//
// `apps/order-service/src/utils/order-events-replay.ts` decides which rows to compare by
// INCLUSION: only a row whose `sessionId` is a bare UUID is treated as the product's, because
// the checkout mints one in a single place and writes it on the row it creates. That rule is
// safe only while this stays true, and nothing else holds it - a second create path, or a
// create that stopped supplying the field, would silently drop real orders out of the replay
// and the summary would report them as fixtures.
//
// So this scans the create sites the way `order-number-create-site.spec.ts` scans them for the
// order number, and for the same reason: the schema cannot make the field required on a
// collection that already holds rows, so the create site is what closes the gap. It reads the
// VALUE, not the field name - `sessionId: undefined` names the field and writes a row the
// replay excludes - and it follows that value to the mint the way the language would: the name
// has to be bound from `crypto.randomUUID()` in a scope that actually encloses the call, and a
// name the enclosing function takes as a PARAMETER is not that binding, however many other
// functions in the file mint one under the same name.
//
// It reads code, not comments or string contents: a comment can name a field the call does not
// write, and a `{` inside a string literal is not a bracket.
//
// It fails on its own blindness too: a scan that finds no create site is a failure here, not a
// pass, and the scanner is exercised against a good and several bad fixtures - including a
// second create path that receives the id as a parameter - so a change that breaks the scanner
// reds the suite rather than approving every file.
//
// WHAT THIS SCAN'S POPULATION IS. The matcher below reads every `.orders.create|createMany|upsert`
// call under `apps/` and `packages/`, and at this tree that set has exactly one member: the
// `tx.orders.create` in `apps/order-service/src/controllers/order/payment.ts`, the one place an
// order row is created. So "every create" and "this create" are the same set here, and a second
// create path anywhere under those two directories is the only thing that would separate them.
//
// One call in that file is mistaken for a member often enough to write down: the same checkout
// passes a `sessionId` to `claimCouponForCheckout`, 118 lines above the create (`:1348` to `:1466`). That is
// an argument of the coupon claim, not a create - it writes a claim, never an order row - and it
// is outside this population. A placeholder put on it changes no order row and reds nothing here,
// and that silence is the instrument working: the probe asked about a site the scan never claimed
// to read. The question "is this call in the population" is answered by the matcher, not by
// whether a `sessionId` appears in the file; measured at 28ec8303, a placeholder on the create
// reds this suite and names the site, and the same placeholder on the claim's argument gives 13
// passed and 0 failed.
import fs from "node:fs";
import path from "node:path";

const ROOT = path.join(__dirname, "..", "..");

/** The calls that write an order row. `upsert` can create one. */
const CREATE_CALL = /\.orders\.(create|createMany|upsert)\s*\(/g;

const OPENERS = "({[";
const CLOSERS = ")}]";

/**
 * The source with comments blanked to spaces and string contents left as they are, so a
 * position in the result is the same position in the source. Comments are blanked rather than
 * removed because a comment inside a call can name a field the call does not write.
 */
const maskComments = (source: string): string => {
  const out = source.split("");
  let index = 0;
  while (index < source.length) {
    const char = source[index];
    const next = source[index + 1];
    if (char === "/" && next === "/") {
      while (index < source.length && source[index] !== "\n") {
        out[index] = " ";
        index += 1;
      }
    } else if (char === "/" && next === "*") {
      out[index] = " ";
      out[index + 1] = " ";
      index += 2;
      while (index < source.length && !(source[index] === "*" && source[index + 1] === "/")) {
        if (source[index] !== "\n") out[index] = " ";
        index += 1;
      }
      if (index < source.length) {
        out[index] = " ";
        out[index + 1] = " ";
        index += 2;
      }
    } else if (char === '"' || char === "'" || char === "`") {
      index += 1;
      while (index < source.length && source[index] !== char) {
        if (source[index] === "\\") index += 1;
        index += 1;
      }
      index += 1;
    } else {
      index += 1;
    }
  }
  return out.join("");
};

/** The index of the bracket that closes the one at `openIndex`, counting brackets outside strings. */
const closingBracket = (code: string, openIndex: number): number => {
  let depth = 0;
  for (let index = openIndex; index < code.length; index++) {
    const char = code[index];
    if (char === '"' || char === "'" || char === "`") {
      index += 1;
      while (index < code.length && code[index] !== char) {
        if (code[index] === "\\") index += 1;
        index += 1;
      }
      continue;
    }
    if (OPENERS.includes(char)) depth += 1;
    else if (CLOSERS.includes(char)) {
      depth -= 1;
      if (depth === 0) return index;
    }
  }
  return code.length - 1;
};

/** The text of one call, from its opening bracket to the matching close. */
const callText = (code: string, openIndex: number): string =>
  code.slice(openIndex, closingBracket(code, openIndex) + 1);

type Scope = {
  start: number;
  end: number;
  params: string[];
};

const NOT_A_FUNCTION = new Set([
  "if",
  "for",
  "while",
  "switch",
  "catch",
  "return",
  "function",
  "do",
  "else",
  "typeof",
  "new",
  "await",
]);

/** The identifiers a parameter list binds, without types or defaults. */
const paramNames = (params: string): string[] => {
  const names: string[] = [];
  for (const part of params.split(",")) {
    const name = /^\s*(?:\.\.\.)?\s*([A-Za-z_$][\w$]*)/.exec(part)?.[1];
    if (name && !NOT_A_FUNCTION.has(name)) names.push(name);
  }
  return names;
};

/**
 * Every function body in the file, with the names it takes as parameters. Three shapes cover
 * this tree: `function f(...) {`, `const f = (...) => {` (and `async`), and a method
 * `f(...) {` inside an object or class. An arrow whose body is an expression gets the range of
 * the first block after its parameters, which is the callback it hands its work to.
 */
const functionScopes = (code: string): Scope[] => {
  const scopes: Scope[] = [];
  const starts: { index: number; params: string }[] = [];
  const patterns = [
    /(?:^|[^\w$.])(?:async\s+)?function\s+[A-Za-z_$][\w$]*\s*\(([^()]*)\)/g,
    /(?:const|let|var)\s+[A-Za-z_$][\w$]*\s*(?::[^=]+)?=\s*(?:async\s*)?(?:function\s*[A-Za-z_$]*\s*)?\(([^()]*)\)\s*(?::[^=]+)?(?:=>)?/g,
    /(?:^|\n)\s*(?:async\s+)?([A-Za-z_$][\w$]*)\s*\(([^()]*)\)\s*(?::[^=]+)?(?=\{)/g,
  ];
  for (const pattern of patterns) {
    for (const match of code.matchAll(pattern)) {
      const params = pattern === patterns[2] ? (match[2] ?? "") : (match[1] ?? "");
      if (pattern === patterns[2] && NOT_A_FUNCTION.has(match[1] ?? "")) continue;
      starts.push({ index: (match.index ?? 0) + match[0].length, params });
    }
  }
  for (const start of starts) {
    // The body opens at the first `{` at bracket depth zero from the end of the parameters.
    // An arrow with an expression body has no block of its own: its scope runs to the `;` that
    // ends the expression, which is enough to know which parameters shadow a name inside it.
    let depth = 0;
    let placed = false;
    for (let index = start.index; index < code.length; index++) {
      const char = code[index];
      if (char === '"' || char === "'" || char === "`") {
        index += 1;
        while (index < code.length && code[index] !== char) {
          if (code[index] === "\\") index += 1;
          index += 1;
        }
        continue;
      }
      if (char === "(" || char === "[") depth += 1;
      else if (char === ")" || char === "]") depth -= 1;
      else if (char === "{" && depth <= 0) {
        scopes.push({
          start: start.index,
          end: closingBracket(code, index),
          params: paramNames(start.params),
        });
        placed = true;
        break;
      } else if (char === ";" && depth <= 0) {
        scopes.push({ start: start.index, end: index, params: paramNames(start.params) });
        placed = true;
        break;
      }
    }
    if (!placed) {
      scopes.push({ start: start.index, end: code.length - 1, params: paramNames(start.params) });
    }
  }
  return scopes;
};

/** The scopes enclosing `index`, innermost first. */
const scopeChain = (scopes: Scope[], index: number): Scope[] =>
  scopes.filter((scope) => scope.start <= index && index <= scope.end).sort((a, b) => a.end - a.start - (b.end - b.start));

/** The innermost scope holding `index`, or null at file level. */
const innermostScope = (scopes: Scope[], index: number): Scope | null =>
  scopeChain(scopes, index)[0] ?? null;

/** The text of the `sessionId` value inside one create call, or null when the field is absent. */
const sessionIdValue = (call: string): string | null => {
  const match = /\bsessionId\b/.exec(call);
  if (!match) return null;
  const after = call.slice((match.index ?? 0) + match[0].length);
  // The field is usually written as a shorthand - `data: { userId, shopId, sessionId, total }` -
  // and a shorthand names the identifier it carries, so the value is the name itself.
  if (!/^\s*:/.test(after)) return "sessionId";
  const start = (match.index ?? 0) + match[0].length + after.indexOf(":") + 1;
  const from = call.slice(start).replace(/^\s*/, "");
  const offset = start + (call.slice(start).length - from.length);
  let depth = 0;
  for (let index = offset; index < call.length; index++) {
    const char = call[index];
    if (char === '"' || char === "'" || char === "`") {
      index += 1;
      while (index < call.length && call[index] !== char) {
        if (call[index] === "\\") index += 1;
        index += 1;
      }
      continue;
    }
    if (OPENERS.includes(char)) depth += 1;
    else if (CLOSERS.includes(char)) {
      if (depth === 0) return call.slice(offset, index).trim();
      depth -= 1;
    } else if (char === "," && depth === 0) {
      return call.slice(offset, index).trim();
    }
  }
  return call.slice(offset).trim();
};

// Values that satisfy a "the field is named" test and write a row the replay excludes.
const PLACEHOLDER = /^(?:undefined|null|""|''|``)$/;

/** The mint, called in the field itself. */
const MINT_CALL = /^(?:crypto\.)?randomUUID\s*\(\s*\)$/;

/** A binding of the mint's result: the only source of a product session id. */
const MINT_BINDING = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:await\s+)?(?:crypto\.)?randomUUID\s*\(/g;

type Site = {
  file: string;
  line: number;
  call: string;
  suppliesSessionId: boolean;
  why: string;
};

const scan = (file: string, source: string): Site[] => {
  const code = maskComments(source);
  const scopes = functionScopes(code);
  const bindings = [...code.matchAll(MINT_BINDING)].map((match) => ({
    name: match[1],
    index: match.index ?? 0,
    scope: innermostScope(scopes, match.index ?? 0),
  }));
  const sites: Site[] = [];
  for (const match of code.matchAll(CREATE_CALL)) {
    const at = match.index ?? 0;
    const open = at + match[0].length - 1;
    const text = callText(code, open);
    const value = sessionIdValue(text);
    const root = value ? (/^([A-Za-z_$][\w$]*)/.exec(value)?.[1] ?? "") : "";
    let suppliesSessionId = false;
    let why: string;
    if (value === null) why = "has no sessionId";
    else if (PLACEHOLDER.test(value)) why = `writes sessionId: ${value}`;
    else if (MINT_CALL.test(value)) {
      suppliesSessionId = true;
      why = "mints the session id in the field";
    } else if (root === "") why = `writes sessionId: ${value}`;
    else {
      // The name has to be bound from the mint in a scope that encloses this call, and no
      // enclosing function may take it as a parameter: a parameter shadows the mint, which is
      // how a second create path receives an id it did not mint.
      const fileLevelBinding = bindings.some(
        (candidate) => candidate.name === root && candidate.scope === null && candidate.index < at,
      );
      let reached = false;
      let shadowed: string | null = null;
      for (const scope of scopeChain(scopes, at)) {
        if (scope.params.includes(root)) {
          shadowed = root;
          break;
        }
        const binding = bindings.find(
          (candidate) => candidate.name === root && candidate.scope === scope && candidate.index < at,
        );
        if (binding) {
          reached = true;
          break;
        }
      }
      // A binding at file level is not enough: one id minted when the module loads would be
      // written on every row the process creates, which is a shared id rather than a mint.
      if (!reached && shadowed === null && fileLevelBinding) {
        why = `writes sessionId: ${value}, bound once at file level rather than per checkout`;
        suppliesSessionId = false;
        sites.push({
          file,
          line: source.slice(0, at).split("\n").length,
          call: match[0].replace(/\s*\($/, ""),
          suppliesSessionId,
          why,
        });
        continue;
      }
      suppliesSessionId = reached && shadowed === null;
      why = shadowed
        ? `writes sessionId from a parameter named ${root}`
        : reached
          ? `writes sessionId: ${value}, bound from the mint in an enclosing scope`
          : `writes sessionId: ${value}, which this scope does not bind from the mint`;
    }
    sites.push({
      file,
      line: source.slice(0, at).split("\n").length,
      call: match[0].replace(/\s*\($/, ""),
      suppliesSessionId,
      why,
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
  it("passes a create that supplies a variable bound from the mint", () => {
    const sites = scan(
      "sample.ts",
      `export const checkout = async (tx) => {
         const sessionId = crypto.randomUUID();
         const placed = await tx.orders.create({
           data: { userId, shopId, sessionId, total },
         });
         return placed;
       };`,
    );
    expect(sites).toHaveLength(1);
    expect(sites[0].suppliesSessionId).toBe(true);
  });

  it("reds a create whose id is minted once at file level", () => {
    const sites = scan(
      "sample.ts",
      `const sessionId = crypto.randomUUID();
       export const checkout = async (tx) =>
         tx.orders.create({ data: { userId, sessionId } });`,
    );
    expect(sites).toHaveLength(1);
    expect(sites[0].suppliesSessionId).toBe(false);
    expect(sites[0].why).toContain("file level");
  });

  it("passes a create that calls the mint in the field itself", () => {
    const sites = scan(
      "sample.ts",
      `const placed = await tx.orders.create({
         data: { userId, shopId, sessionId: crypto.randomUUID(), total },
       });`,
    );
    expect(sites[0].suppliesSessionId).toBe(true);
  });

  it("passes a create in a nested function whose name is minted in the enclosing one", () => {
    const sites = scan(
      "sample.ts",
      `export const checkout = async (req, res) => {
         const sessionId = crypto.randomUUID();
         const place = async () => prisma.$transaction(async (tx) => {
           return tx.orders.create({ data: { userId, sessionId } });
         });
         await place();
       };`,
    );
    expect(sites).toHaveLength(1);
    expect(sites[0].suppliesSessionId).toBe(true);
  });

  it("reds a second create path that takes the id as a parameter", () => {
    // The reviewer's walk-past: the file mints under this name, so a file-wide set of bound
    // names approves a create that received an id it did not mint.
    const sites = scan(
      "sample.ts",
      `const sessionId = crypto.randomUUID();
       export const checkout = async () => sessionId;
       const insertFixtureOrder = async (sessionId: string) =>
         prisma.orders.create({ data: { userId, sessionId } });`,
    );
    expect(sites).toHaveLength(1);
    expect(sites[0].suppliesSessionId).toBe(false);
    expect(sites[0].why).toContain("parameter");
  });

  it("reds a create whose id is a parameter of the enclosing function, shadowing the mint", () => {
    const sites = scan(
      "sample.ts",
      `export const checkout = async () => {
         const sessionId = crypto.randomUUID();
         const place = async (sessionId: string) =>
           prisma.orders.create({ data: { userId, sessionId } });
         return place(sessionId);
       };`,
    );
    expect(sites[0].suppliesSessionId).toBe(false);
  });

  it("reds a create that stopped supplying one", () => {
    const sites = scan(
      "sample.ts",
      `const placed = await tx.orders.create({ data: { userId, shopId, total } });`,
    );
    expect(sites).toHaveLength(1);
    expect(sites[0].suppliesSessionId).toBe(false);
  });

  it("reds a placeholder, which names the field and writes a row the replay excludes", () => {
    for (const value of ["undefined", "null", '""', "''"]) {
      const sites = scan(
        "sample.ts",
        `const placed = await tx.orders.create({ data: { userId, shopId, sessionId: ${value} } });`,
      );
      expect(sites[0].suppliesSessionId).toBe(false);
    }
  });

  it("reds a variable the scan cannot follow to the mint", () => {
    const sites = scan(
      "sample.ts",
      `const sessionId = "sess-money3-1797063799073";
       const placed = await tx.orders.create({ data: { userId, shopId, sessionId } });`,
    );
    expect(sites[0].suppliesSessionId).toBe(false);
  });

  it("does not end a call at a bracket inside a string", () => {
    // A brace in a string used to end the call early, which read a create with no session id
    // as a passing site and hid the one after it.
    const sites = scan(
      "sample.ts",
      `await tx.orders.create({ data: { note: "a { b", userId } });
       await tx.orders.create({ data: { sessionId: crypto.randomUUID() } });`,
    );
    expect(sites).toHaveLength(2);
    expect(sites[0].suppliesSessionId).toBe(false);
    expect(sites[1].suppliesSessionId).toBe(true);
  });

  it("does not read a field out of a comment", () => {
    const sites = scan(
      "sample.ts",
      `const placed = await tx.orders.create({
         data: {
           // the sessionId is minted above and written here
           userId,
         },
       });`,
    );
    expect(sites[0].suppliesSessionId).toBe(false);
  });

  it("sees a create hidden inside an upsert", () => {
    const sites = scan("sample.ts", `await prisma.orders.upsert({ where: { id }, create: { userId } });`);
    expect(sites).toHaveLength(1);
    expect(sites[0].suppliesSessionId).toBe(false);
  });
});

describe("the tree", () => {
  it("creates every order with the minted session id", () => {
    const sites = [path.join(ROOT, "apps"), path.join(ROOT, "packages")].flatMap((dir) =>
      scanTree(dir).map((site) => ({ ...site, file: path.relative(ROOT, path.join(dir, site.file)) })),
    );
    // The blindness check: no site found is a failure, not a pass.
    expect(sites.length).toBeGreaterThan(0);
    const offenders = sites.filter((site) => !site.suppliesSessionId);
    expect(
      offenders.map((site) => `${site.file}:${site.line} ${site.call} ${site.why}`),
    ).toEqual([]);
  });
});
