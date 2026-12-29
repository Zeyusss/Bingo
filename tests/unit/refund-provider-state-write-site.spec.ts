// Every write that records the provider's last reading names the reading and its date together.
//
// `orders.refundProviderState` and `orders.refundProviderReadAt` are one fact, and the row family they
// join is entirely about values whose age nobody can see: a reading with no date is a claim with no
// age, and a date with no reading is a stamp nobody can interpret. The column comment states the rule;
// this is the case that keeps the three write sites to it, because the write-level cases can only reach
// the one the sweep owns: the doors' writes go through `recordRefundOnOrder` with a returned
// descriptor, and the sweep's hand-over runs inside a `$transaction` that `recordOrderEventOnly`
// refuses a fake client for. A real database drives those, and that is the integration suite's job.
//
// So this reads the source the way `order-state-version-create-site.spec.ts` reads the create sites:
// comments masked, `data:` objects extracted by brace counting, and the scanner exercised against
// fixtures below so a change that breaks the scanner reds this file rather than approving every site
// in the tree. It fails on its own blindness - a file with no pair write is a failure, not a pass -
// and it holds every file ON ITS LIST to the pair. **The list is the rule:** a writer added tomorrow
// is held once it is added to `WRITERS`, and the case cannot discover one. A new writer reds the
// census until someone writes it down, and writing it down is where a person sees the pair and
// chooses to keep it; the census itself does not know what the pair is. Discovery - walking the tree
// for writers instead of holding a list - is its own row.
//
// What it does not prove: brace counting reads the source as written, string contents included, so a
// `{` inside a string literal unbalances the object it sits in and that site reads as a failure. That
// is a false RED, never a false green, and the fixtures pin which direction the scanner errs in. It
// also says nothing about what the value is - only that no site writes one half without the other.
//
// And it reads two spellings only: a `data: { ... }` object and a `return { ... }` object. A write
// whose descriptor is built as a `const` and passed by name - `const data = { ... };` then
// `tx.orders.updateMany({ where, data })` - is invisible to it, in a file on this list as much as in
// one that is not. Measured on 2026-12-29 with a probe writing `refundProviderState` and no
// `refundProviderReadAt` that way inside `settle-pending-refund.ts`: this file stayed green 5 of 5 in
// every shape tried. `count-guard-check` names the writer when it is a new function (1 unlisted) and
// does not name it at all when an existing site's data is hoisted into a const, so the pair goes
// unchecked in that shape too. Following a named object is its own row, for the lane that owns the
// guard scripts.
import fs from "node:fs";
import path from "node:path";

const ROOT = path.join(__dirname, "..", "..");

/**
 * Every file on this list is held to the pair. The list is the rule, not a discovery: a writer added
 * tomorrow is held once it is added here, and nothing finds it for you.
 */
const WRITERS = [
  "apps/order-service/src/utils/settle-pending-refund.ts",
  "apps/order-service/src/controllers/order/orders.ts",
];

/** Comments blanked to spaces, so a position in the result is the same position in the source. */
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
      continue;
    }
    if (char === "/" && next === "*") {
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
      continue;
    }
    index += 1;
  }
  return out.join("");
};

/** Every `data: { ... }` object in the source, by brace counting. */
const dataObjectsIn = (source: string): string[] => {
  const found: string[] = [];
  const opener = /data: \{/g;
  let match: RegExpExecArray | null = opener.exec(source);
  while (match) {
    const start = match.index + match[0].length - 1;
    let depth = 0;
    for (let index = start; index < source.length; index += 1) {
      if (source[index] === "{") depth += 1;
      else if (source[index] === "}") {
        depth -= 1;
        if (depth === 0) {
          found.push(source.slice(start, index + 1));
          break;
        }
      }
    }
    match = opener.exec(source);
  }
  return found;
};

/**
 * Every `return { ... }` object too.
 *
 * The doors do not build a `data:` literal: they hand `recordRefundOnOrder` a callback that RETURNS the
 * descriptor, and the callee turns it into the write. A scan that only read `data:` would find the
 * sweep and none of the doors, which is the blindness this case exists to refuse.
 */
const returnedObjectsIn = (source: string): string[] => {
  const found: string[] = [];
  const opener = /return \{/g;
  let match: RegExpExecArray | null = opener.exec(source);
  while (match) {
    const start = match.index + match[0].length - 1;
    let depth = 0;
    for (let index = start; index < source.length; index += 1) {
      if (source[index] === "{") depth += 1;
      else if (source[index] === "}") {
        depth -= 1;
        if (depth === 0) {
          found.push(source.slice(start, index + 1));
          break;
        }
      }
    }
    match = opener.exec(source);
  }
  return found;
};

const writeObjectsIn = (source: string): string[] => [
  ...dataObjectsIn(maskComments(source)),
  ...returnedObjectsIn(maskComments(source)),
];

const names = (object: string, key: string): boolean => new RegExp(`\\b${key}\\b`).test(object);
const STATE = "refundProviderState";
const READ_AT = "refundProviderReadAt";

/** The objects that write the pair, in any file, whichever way the status is spelled there. */
const pairWrites = (source: string): string[] => writeObjectsIn(source).filter((object) => names(object, STATE));

describe("the writes that record the provider's reading", () => {
  it("finds the writes it is about in every file on its list, and fails on its own blindness", () => {
    for (const file of WRITERS) {
      const source = fs.readFileSync(path.join(ROOT, file), "utf8");
      // `orders.ts` returns the status as a variable (`refundStatus,`), so the anchor is the pair
      // itself rather than a manual literal: a case that only saw `refundStatus: 'manual'` would find
      // nothing in the door and pass while proving nothing.
      expect(pairWrites(source).length).toBeGreaterThan(0);
    }
    // The scanner's own blindness, exercised: a source with no pair yields no site, so the assertion
    // above cannot be satisfied by an extractor that returns something for anything.
    expect(pairWrites("const x = { data: { refundStatus: 'manual' } };")).toHaveLength(0);
  });

  it("names the reading and its date together in every write that records one", () => {
    // This is the wiring itself. Removing the pair from a write leaves every other case in the tree
    // green - the mapping is still right, and nothing reads the columns yet - so this is the only
    // thing standing between the columns and a write that never lands.
    for (const file of WRITERS) {
      const source = fs.readFileSync(path.join(ROOT, file), "utf8");
      for (const writer of pairWrites(source)) expect(names(writer, READ_AT)).toBe(true);
    }
  });

  it("never names one half of the pair without the other, at any write in a listed file", () => {
    // The rule is the column's, and it is applied to every file on the list: a writer added to the
    // list tomorrow is held to it, which is the point of asserting the invariant rather than the site.
    // A writer nobody lists is not held, and that is said in the header rather than implied here.
    for (const file of WRITERS) {
      const source = fs.readFileSync(path.join(ROOT, file), "utf8");
      const objects = writeObjectsIn(source);
      const withState = objects.filter((object) => names(object, STATE));
      const withDate = objects.filter((object) => names(object, READ_AT));
      expect(withState.length).toBeGreaterThan(0);
      expect(withDate).toHaveLength(withState.length);
      for (const object of withState) expect(names(object, READ_AT)).toBe(true);
      for (const object of withDate) expect(names(object, STATE)).toBe(true);
    }
  });

  it("names the pair in both of the case door's returns, not only the one a case happens to drive", () => {
    // The case door builds two descriptors - the arm whose total prices no refund, and the ordinary
    // one - and the arm a unit case drives is the ordinary one. Deleting the pair from the other arm
    // leaves every other case in the tree green, so the count inside this one block is the assertion.
    const source = maskComments(
      fs.readFileSync(path.join(ROOT, "apps/order-service/src/controllers/order/orders.ts"), "utf8"),
    );
    const start = source.indexOf("const refundRecord =");
    expect(start).toBeGreaterThan(-1);
    // The arrow's own body, not the destructured parameters: the first `{` after the name is the
    // parameter object's.
    const arrow = source.indexOf("=> {", start);
    expect(arrow).toBeGreaterThan(-1);
    let depth = 0;
    let end = arrow;
    for (let index = source.indexOf("{", arrow); index < source.length; index += 1) {
      if (source[index] === "{") depth += 1;
      else if (source[index] === "}") {
        depth -= 1;
        if (depth === 0) {
          end = index;
          break;
        }
      }
    }
    const block = source.slice(start, end);
    const states = block.match(/\brefundProviderState\b/g) ?? [];
    const dates = block.match(/\brefundProviderReadAt\b/g) ?? [];
    // Two returns, and each names both keys.
    expect(states).toHaveLength(2);
    expect(dates).toHaveLength(2);
  });

  it("reds on both ways a site can be wrong, so the extractor is not the thing being trusted", () => {
    const good = "tx.orders.updateMany({ where: { id }, data: { refundStatus: 'manual', refundProviderState: 'unknown', refundProviderReadAt: new Date(now) } });";
    const noDate = "tx.orders.updateMany({ where: { id }, data: { refundStatus: 'manual', refundProviderState: 'unknown' } });";
    const noState = "tx.orders.updateMany({ where: { id }, data: { refundStatus: 'manual', refundProviderReadAt: new Date(now) } });";
    // The fixture is a whole write, so the same extractor the case uses reads it.
    const site = (text: string) => pairWrites(text)[0];
    expect(names(site(good), STATE)).toBe(true);
    expect(names(site(good), READ_AT)).toBe(true);
    // Each half alone is the failure this case exists to catch, and the fixture proves the extractor
    // reports it rather than skipping the site.
    expect(names(site(noDate), STATE) && names(site(noDate), READ_AT)).toBe(false);
    expect(names(site(noState), STATE) && names(site(noState), READ_AT)).toBe(false);
  });
});
