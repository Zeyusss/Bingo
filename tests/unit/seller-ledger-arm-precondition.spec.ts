// A selection wider than the precondition of the function it feeds is a silent loop: the rows it
// over-selects are walked, written by nothing, and counted nowhere. That is what row 2262 was -
// the cash arm selected remitted orders whatever their status, and the writer refuses unless the
// order is Paid and Delivered.
//
// This pins the pairing. The fields are read from the planner's own precondition - `earningEntryFor`
// in `packages/utils/seller-ledger.ts`, which is where "may this order earn at all" now lives; the
// writer's inline `canEarn` copy was deleted when the release ladder moved the wait onto the row, and
// with it went the second spelling of the same four facts - so a field added to the precondition
// starts being required of every arm the day it lands; an arm that means to leave one out has to say
// so, with the reason, in DECLARED.
//
// What it cannot know: it reads the precondition as text, so a condition it cannot see as
// `order.<field> === ...` - a helper call, a predicate from another module - is outside it. It also
// only checks that the arm's where NAMES the field, never that it names the same value:
// `status: "Paid"` and `status: "Pending"` both pass here, and the value is the planner's to state.
import { readFileSync } from "fs";
import { join } from "path";
import {
  sellerLedgerCardEarningWhere,
  sellerLedgerCashEarningWhere,
} from "../../apps/order-service/src/utils/seller-ledger-repair-filters";

const planner = readFileSync(
  join(__dirname, "../../packages/utils/seller-ledger.ts"),
  "utf8",
);

/**
 * The fields the earning precondition compares on the order, read from the planner's own expression.
 *
 * `earningEntryFor` is the precondition now: it answers null for an order that cannot earn, and every
 * arm that selects rows for it has to select the fields it reads. The body is taken from the function
 * to the next top-level `export`, so a second function below it cannot leak fields into the set.
 */
const functionBodyOf = (name: string): string => {
  const at = planner.indexOf(`export const ${name} = (`);
  expect(at).toBeGreaterThan(-1);
  const after = planner.indexOf("\nexport ", at + 1);
  return planner.slice(at, after === -1 ? undefined : after);
};

const canEarnFields = (): string[] => {
  // Both halves of the precondition: `earningEntryFor` decides whether the order earns, and
  // `releaseAtOf` decides whether it can be dated - an undelivered order earns nothing, and that test
  // lives in the second function. Reading only the first would say the precondition never looks at
  // `deliveryStatus`, which is the field the whole delivery rule is about.
  const block = functionBodyOf("earningEntryFor") + functionBodyOf("releaseAtOf");
  return [...block.matchAll(/order\.(\w+)\s*(?:===|!==)/g)].map((match) => match[1]);
};

/** The keys an arm's where names, including the ones inside its AND list. */
const fieldsNamedBy = (where: Record<string, any>): string[] => {
  const named = new Set(Object.keys(where));
  for (const clause of Array.isArray(where.AND) ? where.AND : []) {
    for (const key of Object.keys(clause ?? {})) named.add(key);
  }
  return [...named];
};

/** What an arm leaves out of the precondition, and whether it said why. */
const gaps = (where: Record<string, any>, fields: string[], declared: string[]): string[] => {
  const named = fieldsNamedBy(where);
  return fields.filter((field) => !named.includes(field) && !declared.includes(field));
};

// Omissions that are decisions. Each names the arm and the field, and the reason is the whole
// point: an omission without one is the silent loop this file exists to catch.
const DECLARED: Array<{ arm: string; field: string; reason: string }> = [
  {
    arm: "cash",
    field: "status",
    reason:
      "Omitted on purpose: the arm's own job is to find a remitted order whatever its status, because the status can move after the remittance and a where that pinned Paid would stop looking at the row that needs looking at. What it does instead is report the rows the writer refuses - `cannotEarnCashOrders`, with the ids, from the sync's own `earningWhy` - so the over-selection is a number a person sees rather than a silent loop (row 2262).",
  },
  {
    arm: "cash",
    field: "fundsHeldBy",
    reason:
      "Omitted on purpose, and this one is the precondition's own structure: `canEarn` reads `isCashOnDelivery(order.paymentMethod) || order.fundsHeldBy === \"platform\"`, so `fundsHeldBy` is the alternative a card order satisfies. The arm's rows are filtered to cash orders in the loop (`isCashOnDelivery`), which is the first operand, so the second cannot apply to them. Requiring it here would select nothing.",
  },
  {
    arm: "cash",
    field: "deliveryStatus",
    reason:
      "Same omission and the same reason: the cash arm keys on the remittance, not on the delivery, and an order whose cash is recorded before its delivery transition is exactly a row this arm must keep looking at. It is reported by the same counter.",
  },
];

const declaredFor = (arm: string) => DECLARED.filter((entry) => entry.arm === arm).map((entry) => entry.field);

const NOW = new Date("2026-12-12T10:00:00.000Z");

it("reads the fields the writer's own precondition compares", () => {
  const fields = canEarnFields();
  expect(fields).toEqual(expect.arrayContaining(["status", "deliveryStatus", "isDeleted", "fundsHeldBy"]));
});

it("the cash arm names every field the precondition reads, or declares the omission", () => {
  const where = sellerLedgerCashEarningWhere(NOW);
  expect(gaps(where, canEarnFields(), declaredFor("cash"))).toEqual([]);
  expect(fieldsNamedBy(where)).toContain("cashRemittedAt");
});

it("the card arm names every field the precondition reads", () => {
  const where = sellerLedgerCardEarningWhere(NOW);
  expect(gaps(where, canEarnFields(), declaredFor("card"))).toEqual([]);
});

it("catches an arm that drops a field the precondition reads", () => {
  const fields = canEarnFields();
  const missingStatus = { isDeleted: false, deliveryStatus: "Delivered", fundsHeldBy: "platform" };
  expect(gaps(missingStatus, fields, [])).toContain("status");
  expect(gaps(missingStatus, fields, ["status"])).toEqual([]);
});

it("sees a field named inside the arm's AND list, not only at the top level", () => {
  expect(fieldsNamedBy({ isDeleted: false, AND: [{ status: "Paid" }] })).toContain("status");
});

it("every declared omission has a reason, and names a field the precondition actually reads", () => {
  const fields = canEarnFields();
  for (const entry of DECLARED) {
    expect(entry.reason.length).toBeGreaterThan(80);
    expect(fields).toContain(entry.field);
  }
});
