// The scan in tests/support/optional-equality-scan.ts, both directions.
//
// A filter that compares an optional column to a literal does not throw on
// Mongo: the field is absent on every row written without it, so the row the
// filter was meant to include is silently left out. This file proves the scan
// catches that shape, and does not catch the shapes that are right - otherwise
// a green scan means nothing.
import fs from "fs";
import path from "path";
import { findBareEqualities, optionalFieldsByModel } from "../support/optional-equality-scan";

const optional = new Map<string, Set<string>>([
  ["orders", new Set(["deliveryStatus", "refundStatus", "deliveryDisputedAt"])],
  ["products", new Set(["isDeleted", "deletedAt"])],
]);

const scan = (source: string) => findBareEqualities(source, optional, "fixture.ts").map((f) => `${f.model}.${f.field}`);

describe("it flags a literal compared against an optional field", () => {
  it("a bare null", () => {
    expect(scan(`db.orders.findMany({ where: { refundStatus: null } });`)).toEqual(["orders.refundStatus"]);
  });

  it("equals null", () => {
    expect(scan(`db.orders.findMany({ where: { refundStatus: { equals: null } } });`)).toEqual(["orders.refundStatus"]);
  });

  it("a bare false on an optional Boolean", () => {
    expect(scan(`db.products.findMany({ where: { isDeleted: false } });`)).toEqual(["products.isDeleted"]);
  });

  it("not: a present value, and notIn", () => {
    expect(scan(`db.orders.count({ where: { refundStatus: { not: "refunded" } } });`)).toEqual(["orders.refundStatus"]);
    expect(scan(`db.orders.count({ where: { refundStatus: { notIn: ["refunded"] } } });`)).toEqual(["orders.refundStatus"]);
  });

  // Row 1636. The operand's kind is not the question: a `not` on an optional field misses the
  // absent rows whatever is on the right of it. This case is the one that would have caught the
  // reinstatement claim, which filtered `{ not: disputeId }` on a column written after it.
  it("not: an identifier, a member access, or a computed value", () => {
    expect(scan(`db.orders.count({ where: { refundStatus: { not: disputeId } } });`)).toEqual(["orders.refundStatus"]);
    expect(scan(`db.orders.count({ where: { refundStatus: { not: input.disputeId } } });`)).toEqual(["orders.refundStatus"]);
    expect(scan(`db.orders.count({ where: { refundStatus: { not: states.at(0) } } });`)).toEqual(["orders.refundStatus"]);
  });

  it("still leaves not: null alone, because that asks for the field to be present", () => {
    expect(scan(`db.orders.count({ where: { refundStatus: { not: null } } });`)).toEqual([]);
  });

  it("inside an AND / OR arm", () => {
    expect(scan(`db.orders.updateMany({ where: { AND: [{ OR: [{ deliveryStatus: null }] }] } });`)).toEqual([
      "orders.deliveryStatus",
    ]);
  });

  it("in a where held in a local const", () => {
    expect(scan(`const where = { refundStatus: null };\ndb.orders.findMany({ where });`)).toEqual(["orders.refundStatus"]);
  });
});

describe("it does not flag what is right", () => {
  it("a filter for a present value", () => {
    expect(scan(`db.orders.findMany({ where: { refundStatus: "pending", deliveryStatus: "Delivered" } });`)).toEqual([]);
  });

  it("a null paired with isSet in the same OR, which is what unset() emits", () => {
    expect(scan(`db.orders.findMany({ where: { OR: [{ refundStatus: null }, { refundStatus: { isSet: false } }] } });`)).toEqual([]);
  });

  it("a notIn paired with isSet in the same OR", () => {
    expect(
      scan(`db.orders.findMany({ where: { AND: [{ OR: [{ refundStatus: { notIn: ["refunded"] } }, { refundStatus: { isSet: false } }] }] } });`),
    ).toEqual([]);
  });

  it("unset() spread into the where, and notDeletedOptional", () => {
    expect(scan(`db.orders.findMany({ where: { ...unset("refundStatus"), AND: [unset("deliveryDisputedAt")] } });`)).toEqual([]);
    expect(scan(`db.products.findMany({ where: notDeletedOptional });`)).toEqual([]);
  });

  it("a required field", () => {
    expect(scan(`db.orders.findMany({ where: { isDeleted: false } });`)).toEqual([]);
  });

  it("a present value on an optional field, including not: null", () => {
    expect(scan(`db.orders.findMany({ where: { deliveryStatus: { not: null } } });`)).toEqual([]);
  });
});

describe("the schema it reads", () => {
  it("knows which fields are optional, so a clean tree is not a vacuous one", () => {
    const schema = optionalFieldsByModel(path.resolve(__dirname, "../../prisma/schema.prisma"));
    // Optional on master.
    expect(schema.get("orders")?.has("refundStatus")).toBe(true);
    expect(schema.get("orders")?.has("deliveryStatus")).toBe(true);
    expect(schema.get("products")?.has("isDeleted")).toBe(true);
    expect(schema.get("sliders")?.has("startDate")).toBe(true);
    // Required on master: a filter on these is not a bare-equality risk.
    expect(schema.get("orders")?.has("isDeleted")).toBe(false);
    expect(schema.get("orders")?.has("total")).toBe(false);
    // And it read a real schema, not an empty map.
    expect([...schema.values()].filter((f) => f.size > 0).length).toBeGreaterThan(20);
  });
});

// Findings that are real and knowingly left in place. The guard's job is to keep the tree free
// of NEW ones, not to pretend an existing one is not there. Each entry names the file, the field
// and the exact text of the clause it covers, says how many findings it covers, and says why that
// clause is not being changed here.
//
// The key is the file, the field and the text - and the text is what keeps this list from becoming
// a mute. A substitution (`{ not: sessionId }` -> `{ not: somethingElse }`) changes the text, so the
// finding matches no entry and is reported, and the entry that described it is reported stale in the
// same run. Both directions are caught without pinning a position.
//
// What the key deliberately does not carry is the line number, and it used to. Every unrelated
// insertion above the clause turned this suite red until someone bumped the number - a tax paid by
// every edit in that file, and one that pushes a tired cutter to bump it without re-reading the
// clause. Dropping it costs disambiguation, so `count` pays for it: an entry covers exactly the
// number of findings it names, and one more finding with the same file, field and text is reported
// as unexpected rather than covered by the entry that was already there.
type Exemption = { file: string; field: string; text: string; count: number; reason: string };

const EXEMPT: Exemption[] = [
 {
    file: "apps/order-service/src/controllers/order/payment.ts",
    field: "orders.sessionId",
    text: "sessionId: { not: sessionId }",
    // One finding: that file holds this clause once. A second identical clause landing there is
    // reported rather than covered - that is what the count is for.
    count: 1,
    reason:
      "the stale-session sweep's `sessionId: { not: sessionId }` never matches a pending order with no sessionId. Adding the absent arm changes which orders the sweep abandons - an order with no session yet may be one being created right now - so it is a decision about the sweep's intent, not a clause shape. Filed as its own row.",
  },
  {
    file: "apps/order-service/src/controllers/order/reconciliation.ts",
    field: "orders.needsReconciliationAt",
    text: "needsReconciliationAt: null",
    // One finding: the lost-chargeback close's read-back of the figure the sync wrote. Its claim is
    // the row this transaction has just closed, so the stamp is present on it - as an explicit null,
    // which is what the close's own update wrote - and matching that null is the intent: a row that
    // left the queue between the read and this write must not take the figure. Reading it as absent
    // is the opposite of what the clause means here, so it is named rather than rewritten.
    count: 1,
    reason:
      "the clause is a compare-and-set on a stamp this same transaction wrote to null, not a filter over a population: the field is present by construction, so an absent-arm would widen it to rows this close did not write. The one legitimate way to see this clause as a finding is a reader that treats `null` as absent; that reading is wrong for a row the close itself just stamped.",
  },
  {
    file: "apps/admin-service/src/controllers/admin/shipping-zones.ts",
    field: "shipping_zones.ownerShopId",
    text: "ownerShopId: null",
    // Nine findings: every read and write on the zone table in this file is scoped to the platform's
    // own rows, and the nine clauses are identical, which is what one entry with a count covers.
    count: 9,
    reason:
      "the field is present by construction because every write sets it: the push lands on an empty table, the seed creates the six zones with `ownerShopId: null` written explicitly, and every later create writes it too - a shop's rows carry the shop's id. So a bare null selects the platform's table rather than filtering for an absence, and the paired isSet arm has nothing to select here, because absence cannot occur. A row that ever did lack the column would be one no create in this tree wrote. What a reviewer should re-read is the create route and the seed, not these nine clauses.",
  },
  {
    file: "apps/order-service/src/utils/shipping-tables.ts",
    field: "shipping_zones.ownerShopId",
    text: "ownerShopId: null",
    // One finding: the table checkout prices from.
    count: 1,
    reason:
      "the same fact at the read a buyer's delivery is priced from: the zone table loaded here is the platform's, and every row in it was created with the column written explicitly - the seed writes it on all six zones and no later create omits it - so the null is a selection rather than an absence, and the paired isSet arm has nothing to select. Absence cannot occur, so the pair would change nothing here.",
  },
 
];

// A finding as the tree case reads it: the scan's own fields, plus the file relative to the root.
type Site = { file: string; field: string; text: string; line: number };

const keyOf = (site: { file: string; field: string; text: string }) =>
  `${site.file} ${site.field} ${site.text}`;

const describeSite = (site: Site) => `${site.file}:${site.line} ${site.field} ${site.text}`;

/**
 * What the tree case asserts, split out so the three cases below can drive it with fixtures instead
 * of with the tree. `unexpected` is every finding the list does not cover - including the second of
 * two identical clauses when the entry claims one - and `stale` is every entry that covers fewer
 * findings than it claims.
 */
const compare = (entries: Exemption[], findings: Site[]) => {
  const covered = new Map<string, number>();
  const unexpected: Site[] = [];
  for (const finding of findings) {
    const key = keyOf(finding);
    const entry = entries.find((e) => keyOf(e) === key);
    const already = covered.get(key) ?? 0;
    covered.set(key, already + 1);
    if (!entry || already + 1 > entry.count) unexpected.push(finding);
  }
  const stale = entries.filter((e) => (covered.get(keyOf(e)) ?? 0) < e.count).map(keyOf);
  return { unexpected, stale };
};

describe("the exemption list", () => {
  // These three drive the list's own mechanics with the entry that came first, so they hold it as a
  // one-entry fixture: a second real exemption would otherwise read as a stale entry in every one of
  // them, which says nothing about the mechanic each case is about.
  const site = (over: Partial<Site> = {}): Site => ({
    file: "apps/order-service/src/controllers/order/payment.ts",
    field: "orders.sessionId",
    text: "sessionId: { not: sessionId }",
    line: 1777,
    ...over,
  });

  it("stays green when a comment above the clause moves it", () => {
    // The row this cut comes from: the same clause, ten lines further down, after an unrelated
    // comment block landed above it. Nothing about the clause changed, so nothing should red - and
    // before this cut the line in the key made exactly that red until the number was bumped.
    const { unexpected, stale } = compare([EXEMPT[0]], [site({ line: 1787 })]);
    expect(unexpected).toEqual([]);
    expect(stale).toEqual([]);
  });

  it("reds on a changed clause, and names both the site and the entry it left behind", () => {
    const changed = site({ line: 1787, text: "sessionId: { not: otherSessionId }" });
    const { unexpected, stale } = compare([EXEMPT[0]], [changed]);
    expect(unexpected.map(describeSite)).toEqual([describeSite(changed)]);
    expect(stale).toEqual([keyOf(EXEMPT[0])]);
  });

  it("reports a second identical clause rather than letting the first entry cover it", () => {
    // Without a count this is a false green: the entry matches by file, field and text, so the
    // second site - a new bare equality on an optional field in the same file - is never reported.
    const second = site({ line: 2100 });
    const { unexpected, stale } = compare([EXEMPT[0]], [site({ line: 1777 }), second]);
    expect(unexpected.map(describeSite)).toEqual([describeSite(second)]);
    expect(stale).toEqual([]);
  });
});

describe("the tree", () => {
  it("has no bare equality on an optional field", () => {
    const root = path.resolve(__dirname, "../..");
    const schema = optionalFieldsByModel(path.join(root, "prisma/schema.prisma"));
    const walk = (dir: string, out: string[] = []) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (["node_modules", ".next", "dist"].includes(entry.name)) continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full, out);
        else if (/\.tsx?$/.test(entry.name)) out.push(full);
      }
      return out;
    };
    const sites: Site[] = [...walk(path.join(root, "apps")), ...walk(path.join(root, "packages"))].flatMap((file) => {
      const rel = path.relative(root, file);
      return findBareEqualities(fs.readFileSync(file, "utf8"), schema, file).map((f) => ({
        file: rel,
        field: `${f.model}.${f.field}`,
        text: f.text,
        line: f.line,
      }));
    });

    const { unexpected, stale } = compare(EXEMPT, sites);
    expect(unexpected.map(describeSite)).toEqual([]);
    // An entry that covers fewer findings than it claims is stale: the clause was fixed, replaced by
    // a different one, or removed, and the entry has to go rather than sit there muting a site it no
    // longer describes.
    expect(stale).toEqual([]);
  });
});
