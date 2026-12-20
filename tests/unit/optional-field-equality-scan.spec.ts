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
// of NEW ones, not to pretend an existing one is not there. Each entry names the file, the line,
// the field and the exact text of the clause it covers, and says why that clause is not being
// changed here. An entry that matches no finding fails the tree case below, so it cannot rot
// into a permanent mute.
//
// The text matters as much as the position: file, line and field alone would follow the clause
// through a substitution - `{ not: sessionId }` changed to `{ not: somethingElse }` is still a
// negation on orders.sessionId at that line - and an exemption that follows its subject is the
// mute this list exists to prevent. It is also the reason an entry here is expensive to keep:
// one blank line above the clause turns the suite red until the line number is bumped, and that
// is intended. Bumping it means reading the clause again and checking it is still the one the
// reason describes.
const EXEMPT: { file: string; line: number; field: string; text: string; reason: string }[] = [
  {
    file: "apps/order-service/src/controllers/order/payment.ts",
    // Moved again when the checkout began binding its duplicate key to the order insert: the
    // clause itself is unchanged, and it was re-read at its new line rather than bumped blind.
    // Moved once more when this file's local `isWriteConflict` copy was deleted and the predicate
    // came from @packages/utils/write-conflict: that is five lines above this clause, so the
    // number went down rather than up, and the clause is the same `{ not: sessionId }` the reason
    // describes.
    // Moved again by the write-conflict consolidation, which split the two predicates above this
    // clause: the clause itself is unchanged and was re-read at its new line rather than bumped
    // blind, which is what the note above this list asks for.
    // Moved by one when the money-refusal copy module was imported at the top of this file. The
    // clause is the same `{ not: sessionId }` the reason describes, re-read at its new line.
    // Moved by ten when the create-site comment block landed above `let placed` in the same file:
    // the clause is unchanged, and it was re-read at its new line - the sweep's
    // `sessionId: { not: sessionId }`, still the clause the reason describes.
    // Moved by seven when the order row's create began writing its `stateVersion` - a comment
    // above that statement and one field inside it, seven lines, nothing else - and the clause was
    // re-read at its new line rather than bumped blind: it is still the sweep's
    // `sessionId: { not: sessionId }` on `orders.sessionId`.
    line: 1774,
    field: "orders.sessionId",
    text: "sessionId: { not: sessionId }",
    reason:
      "the stale-session sweep's `sessionId: { not: sessionId }` never matches a pending order with no sessionId. Adding the absent arm changes which orders the sweep abandons - an order with no session yet may be one being created right now - so it is a decision about the sweep's intent, not a clause shape. Filed as its own row.",
  },
  {
    file: "apps/order-service/src/controllers/order/orders.ts",
    // The stuck-refund queue's filter, not the close arm's compare-and-set. Two different
    // questions: this is a read that decides which rows a person sees, and the close's write is
    // what decides whether a press wins. The equality is `not: null` and not `isSet` because the
    // clear shapes in this tree write an explicit null - an equality on null is the set that must
    // stay listed, and absence is not a state this column has. It would be wrong if a clear wrote
    // nothing rather than null, or if this filter were the thing that closes a row.
    line: 7004,
    field: "orders.chargebackLossClosedAt",
    text: "chargebackLossClosedAt: null",
    reason:
      "the stuck-refund queue's filter inside getRefundsNeedingAttention. A row a person already closed on its recorded loss must stay out of the queue, and the close writes an explicit null rather than clearing the field, so an equality on null is the set that has to stay listed - `isSet: true, equals: null` would miss those rows and put a closed row back in front of a person with its button. It would be wrong if a clear wrote nothing rather than null, or if this filter were the thing that closes a row; the close's own compare-and-set is declared separately in scripts/optional-column-filters.allow.json, and the two reasons are deliberately not the same argument.",
  },
];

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
    const found = [...walk(path.join(root, "apps")), ...walk(path.join(root, "packages"))].flatMap((file) => {
      const rel = path.relative(root, file);
      return findBareEqualities(fs.readFileSync(file, "utf8"), schema, file).map((f) => ({ ...f, file: rel }));
    });

    const key = (e: { file: string; line: number; field: string; text: string }) =>
      `${e.file}:${e.line} ${e.field} ${e.text}`;
    const matched = new Set<string>();
    const unexpected = found
      .filter((f) => {
        const entry = EXEMPT.find((e) => key(e) === key({ ...f, field: `${f.model}.${f.field}` }));
        if (!entry) return true;
        matched.add(key(entry));
        return false;
      })
      .map((f) => `${f.file}:${f.line} ${f.model}.${f.field} ${f.text}`);
    expect(unexpected).toEqual([]);

    // An exemption that no longer matches anything is stale: the clause moved, was fixed, or was
    // replaced by a different one at the same place, and the entry has to go rather than sit
    // there muting a line it no longer describes.
    const stale = EXEMPT.filter((e) => !matched.has(key(e))).map((e) => key(e));
    expect(stale).toEqual([]);
  });
});
