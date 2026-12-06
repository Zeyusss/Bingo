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
    const found = [...walk(path.join(root, "apps")), ...walk(path.join(root, "packages"))].flatMap((file) =>
      findBareEqualities(fs.readFileSync(file, "utf8"), schema, file).map(
        (f) => `${path.relative(root, file)}:${f.line} ${f.model}.${f.field} ${f.text}`,
      ),
    );
    expect(found).toEqual([]);
  });
});
