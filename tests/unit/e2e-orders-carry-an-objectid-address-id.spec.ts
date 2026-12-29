// The e2e fixtures create orders with a shipping address id, and `getOrderDetails` reads the address
// by that value whenever it is set - `address.id` is `@db.ObjectId`, so a value that is not one makes
// the read raise P2023 and the error middleware answer 400 "Invalid id." on a route that is working.
//
// That is what "addr" did. It cost a real debugging session: a flow that only created orders was fine
// until the first flow read one back, and the 400 read as a route defect rather than a fixture one.
//
// The rule is not "never set it" - checkout refuses a session without an address - and it is not
// "always a real address row" either, because no fixture creates one. It is that the value is
// ObjectId-shaped: null, a 24-hex literal, or a named constant bound to one. A read then finds no row
// and the order renders without an address, which is what a fixture order has.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const E2E = join(__dirname, "../../tests/e2e");

// Every file that mentions the field is read, not a list typed here: a fixture added tomorrow is
// covered the day it is added.
const files = readdirSync(E2E).filter((name) => /\.(mjs|js|ts)$/.test(name));
const sources = files.map((name) => ({ name, text: readFileSync(join(E2E, name), "utf8") }));
const carrying = sources.filter((file) => file.text.includes("shippingAddressId:"));

const OBJECT_ID = /^[0-9a-f]{24}$/;
const declaredObjectIds = (text: string): Set<string> => {
  const names = new Set<string>();
  for (const match of text.matchAll(/const\s+([A-Za-z_$][\w$]*)\s*=\s*["']([0-9a-f]{24})["']/g)) {
    names.add(match[1]);
  }
  return names;
};

const valueOf = (raw: string): string => raw.replace(/,\s*$/, "").trim();
const unquoted = (value: string): string => value.replace(/^["']|["']$/g, "");

const findings: string[] = [];
for (const file of carrying) {
  const named = declaredObjectIds(file.text);
  for (const match of file.text.matchAll(/shippingAddressId:\s*([^,\n]+)/g)) {
    const value = valueOf(match[1]);
    const ok =
      value === "null" ||
      OBJECT_ID.test(unquoted(value)) ||
      named.has(value);
    if (!ok) {
      const line = file.text.slice(0, match.index ?? 0).split("\n").length;
      findings.push(`${file.name}:${line} shippingAddressId: ${value}`);
    }
  }
}

describe("the e2e fixtures' order address id", () => {
  it("is ObjectId-shaped wherever an order is created, so a read of the order cannot 400", () => {
    // The scan has to have found the field before its silence means anything: a renamed field, a
    // moved file or a fixture deleted in a refactor would otherwise read as clean.
    expect(carrying.map((file) => file.name).sort()).toEqual([
      "charge-refund-gate.mjs",
      "flows.mjs",
      "paid-session-held-entry.ts",
      "refund-reconcile.mjs",
    ]);
    const occurrences = carrying.reduce(
      (total, file) => total + [...file.text.matchAll(/shippingAddressId:\s*[^,\n]+/g)].length,
      0,
    );
    // Eighteen, and named: seventeen fixture sites carry the constant (flows.mjs 14, charge-refund-gate
    // 1, refund-reconcile 1, paid-session-held-entry 1) and the eighteenth is #1688's deliberate `null`
    // at flows.mjs:1322, which is correct and is not one of the sites this case is about. A floor
    // rather than the number would let a site revert and stay green, which is the failure this case
    // exists to catch.
    expect(occurrences).toBe(18);
    expect(findings).toEqual([]);
  });
});
