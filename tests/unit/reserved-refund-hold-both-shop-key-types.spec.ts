// The reserved-refund hold, driven end to end over both shop-id forms - the outcome, not the mechanism.
//
// `orders.shopId` is `@db.ObjectId` and live rows hold the plain string as well, so a hold that finds
// its orders through one form only is blind to the other half of the shop - row 3396. The hold now
// reads both halves in ONE aggregation: the shop's refund-populated orders, with their ledger rows
// hung off each one by a `$lookup`, instead of a second raw read whose match was a list of ids
// assembled in JavaScript between the two replies.
//
// So this drives the two populations and asserts the figure each one holds:
// - a shop whose orders are keyed the string way is held for their matured earnings;
// - a shop whose orders are keyed the ObjectId way is held at today's figure;
// - a ledger row stored in the other form from its order is still counted, which is the shape that
//   went missing when a typed re-read replaced the raw one.
//
// The double reads the argument it is given, because that is the only way a double can tell a read that
// covers both forms from one that covers a single form: it models the column's own behaviour - a match
// on the plain string reaches the string-keyed row, a match on `{ $oid }` reaches the typed one, and the
// `$in` over both reaches both - and it models the `$lookup` stage by stage, because a double that
// answered every ledger row regardless would keep this file green with the join's own scope dropped.
// A double that answered every row regardless would keep this case green with the shop scope narrowed,
// which is the class of green test this file exists to avoid.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

import { reservedRefundHoldMinorForShop } from "../../apps/order-service/src/utils/seller-ledger-write";
import { SELLER_ENTRY } from "@packages/utils/seller-ledger";

// The projection the pipeline asks for, applied the way a server applies it: only those keys, plus
// `_id`, which an inclusion projection hands back by default. A double that answered every column
// whatever was asked for would keep these cases green with the projection reverted to `{ _id: 1 }`,
// and the hold would then compute the seller's share from columns that never arrived.
const projectRow = (row: Record<string, any>, pipeline: any[]) => {
  const project = pipeline?.[1]?.$project;
  if (!project || typeof project !== "object") return { ...row };
  const kept: Record<string, any> = { _id: row._id };
  for (const key of Object.keys(project)) {
    if (project[key] && key !== "_id" && key in row) kept[key] = row[key];
  }
  return kept;
};

const SHOP = "0123456789abcdef01234568";
const STRING_ORDER = "0123456789abcdef01234561";
const TYPED_ORDER = "0123456789abcdef01234562";
const MATURED = new Date("2026-12-01T00:00:00Z");

type KeyForm = "string" | "oid";

// One order, with the shop id stored the way that row's shop was written.
const order = (id: string, form: KeyForm) => ({
  // The stored document: `orders.id` is `@map("_id")`, so there is an `_id` and no `id`, and it is
  // written the same way the shop id is. A typed read casts the value it is given, so a row whose
  // `_id` is a plain string is exactly the row a typed `id: { in: [...] }` misses.
  _id: form === "string" ? id : { $oid: id },
  shopId: form === "string" ? SHOP : { $oid: SHOP },
  status: "Paid",
  isDeleted: false,
  paymentMethod: "Card",
  total: 500,
  platformFeeMinor: 5000,
  refundedMinor: 50000,
  refundStatus: "pending",
  deliveryStatus: "Delivered",
  deliveredAt: MATURED,
  deliveryConfirmedAt: MATURED,
});

// The ledger row, with its `orderId` stored the way that row was written. `ledger_entries.orderId` is
// a string column, and live rows hold both the plain string and the ObjectId form of the same id -
// which is why the join has to match both, whatever form the order's own `_id` is in.
const earning = (orderId: string, amountMinor: number, stored: KeyForm = "string") => ({
  account: "seller",
  shopId: SHOP,
  orderId: stored === "string" ? orderId : { $oid: orderId },
  entryType: SELLER_ENTRY.earning,
  direction: "credit",
  amountMinor,
  availableAt: MATURED,
});

// The text of a stored key, the way `$toString` reads it: the hex of an ObjectId, or the string.
const textOf = (value: any): string => String(value?.$oid ?? value);

// What a match on `shopId` reaches, given how the row stored it: BSON equality, so the plain string only
// when the match names the plain string (or both), the `$oid` form only when the match names it (or
// both) - and only for the shop the match names. The value is compared as well as the shape, because a
// match that names one shop must not reach another shop's rows: the original double compared shapes
// only, which was invisible while every seeded row belonged to the same shop.
const formOf = (shopId: unknown): KeyForm =>
  typeof shopId === "object" && shopId !== null && "$oid" in (shopId as Record<string, unknown>) ? "oid" : "string";

const matchReaches = (match: any, value: unknown): boolean => {
  const text = textOf(value);
  const form = formOf(value);
  if (Array.isArray(match?.$in)) {
    return match.$in.some((arm: any) => textOf(arm) === text && formOf(arm) === form);
  }
  if (typeof match === "string") return form === "string" && text === match;
  if (match && typeof match === "object" && "$oid" in match) return form === "oid" && text === textOf(match);
  return false;
};

// What the `$lookup` reaches for one order, read from the stage the code built rather than assumed: a
// join that dropped the account, the shop's two forms, or one of the two id arms answers differently
// here, which is the only way a double can tell those apart.
const lookupReaches = (lookup: any, order: any, row: ReturnType<typeof earning>): boolean => {
  const inner = Array.isArray(lookup?.pipeline) ? lookup.pipeline : [];
  const scope = inner.find((stage: any) => stage?.$match && !stage.$match.$expr)?.$match ?? {};
  if (scope.account !== undefined && scope.account !== row.account) return false;
  if (scope.shopId !== undefined && !matchReaches(scope.shopId, row.shopId)) return false;
  const arms = inner.find((stage: any) => stage?.$match?.$expr)?.$match.$expr?.$or ?? [];
  // `$eq` compares values, so the value arm reaches only a row stored the same way the order's `_id`
  // is; the text arm compares both sides as text and reaches either form.
  const sameForm = arms.some((arm: any) => arm?.$eq?.[0] === "$orderId" && arm?.$eq?.[1] === "$$orderKey");
  if (sameForm && JSON.stringify(row.orderId) === JSON.stringify(order._id)) return true;
  const textForm = arms.some(
    (arm: any) =>
      typeof arm?.$eq?.[0] === "object" &&
      arm.$eq[0]?.$toString?.$ifNull?.[0] === "$orderId" &&
      arm?.$eq?.[1]?.$toString === "$$orderKey",
  );
  return textForm && textOf(row.orderId) === textOf(order._id);
};

const clientFor = (orders: Array<ReturnType<typeof order>>, ledger: Array<ReturnType<typeof earning>>) => ({
  // `ledger_entries` is deliberately absent. The hold reads once, through the join, so a second raw
  // read of the ledger is a TypeError here rather than a figure assembled from two replies that
  // nobody noticed had drifted apart.
  orders: {
    aggregateRaw: jest.fn(async ({ pipeline }: any = {}) => {
      const match = pipeline?.[0]?.$match ?? {};
      const states = match.refundStatus?.$in;
      const lookup = (pipeline ?? []).find((stage: any) => stage?.$lookup)?.$lookup;
      return orders
        .filter((row) => matchReaches(match.shopId, row.shopId))
        .filter((row) => (Array.isArray(states) ? states.includes(row.refundStatus) : true))
        // The row through the projection it was given: an id alone would be a reply the client no
        // longer makes, and every column regardless of the pipeline would be a reply that cannot
        // catch the projection going back to `{ _id: 1 }`.
        .map((row) => {
          const projected = projectRow(row, pipeline ?? []);
          if (!lookup) return projected;
          return {
            ...projected,
            rows: ledger
              .filter((ledgerRow) => lookupReaches(lookup, row, ledgerRow))
              .map((ledgerRow) => ({
                orderId: ledgerRow.orderId,
                entryType: ledgerRow.entryType,
                direction: ledgerRow.direction,
                amountMinor: ledgerRow.amountMinor,
                availableAt: { $date: MATURED.toISOString() },
              })),
          };
        });
    }),
    findMany: async ({ where }: any = {}) => {
      const ids = where?.id?.in;
      if (!Array.isArray(ids)) return orders;
      // The client casts the filter to the field's type - `orders._id` is `@db.ObjectId` - so a row
      // whose `_id` is a plain string does not match, whatever the string says. A double comparing
      // the string form would reach both forms and would keep this file green over row 3396.
      return orders.filter(
        (row) =>
          formOf(row._id) === "oid" &&
          ids.map((value: any) => String(value?.$oid ?? value)).includes(String(row._id)),
      );
    },
  },
});

describe("the reserved-refund hold, over the two ways a shop's orders are keyed", () => {
  it("holds a shop whose orders are keyed the string way for their matured earnings", () => {
    // The row's own case: before the shop scope covered both forms this answered 0, and the seller's
    // available figure read as money nobody had reserved against the refund.
    const client = clientFor([order(STRING_ORDER, "string")], [earning(STRING_ORDER, 45000)]);

    return expect(reservedRefundHoldMinorForShop(SHOP, client as never)).resolves.toBe(45000);
  });

  it("holds a shop whose orders are keyed the ObjectId way at today's figure", () => {
    // The control, and the half that must not move: a shop whose rows are typed the ordinary way is
    // held exactly as it was before any of this.
    const client = clientFor([order(TYPED_ORDER, "oid")], [earning(TYPED_ORDER, 45000)]);

    return expect(reservedRefundHoldMinorForShop(SHOP, client as never)).resolves.toBe(45000);
  });

  it("holds both halves of a shop whose orders are keyed both ways", () => {
    // The population the defect is about: one shop, two rows, one per form. A read that covers one
    // form holds one of them and reports a figure that is short by the other's earning.
    const client = clientFor(
      [order(STRING_ORDER, "string"), order(TYPED_ORDER, "oid")],
      [earning(STRING_ORDER, 45000), earning(TYPED_ORDER, 20000)],
    );

    return expect(reservedRefundHoldMinorForShop(SHOP, client as never)).resolves.toBe(65000);
  });

  it("holds nothing for a refund that has already settled, whichever form the shop is keyed in", () => {
    // The population rule is unchanged by any of this: a settled refund is out of the reservation
    // states, so neither form contributes a hold.
    const settled = { ...order(STRING_ORDER, "string"), refundStatus: "refunded" };
    const client = clientFor([settled], [earning(STRING_ORDER, 45000)]);

    return expect(reservedRefundHoldMinorForShop(SHOP, client as never)).resolves.toBe(0);
  });

  it("reads the hold in one aggregation, with the ledger rows joined into it", async () => {
    // The close condition of row 3402, measured rather than stated: one round trip. The double has no
    // `ledger_entries` member at all, so the second raw read this function used to make is a
    // TypeError here, and the count below is what reds if a second read comes back another way.
    const client = clientFor([order(STRING_ORDER, "string")], [earning(STRING_ORDER, 45000)]);

    await expect(reservedRefundHoldMinorForShop(SHOP, client as never)).resolves.toBe(45000);
    const aggregateRaw = client.orders.aggregateRaw as jest.Mock;
    expect(aggregateRaw).toHaveBeenCalledTimes(1);
    const pipeline = aggregateRaw.mock.calls[0][0].pipeline;
    const lookups = pipeline.filter((stage: any) => stage?.$lookup);
    expect(lookups.length).toBe(1);
    expect(lookups[0].$lookup.from).toBe("ledger_entries");
    expect(lookups[0].$lookup.as).toBe("rows");
  });

  it("counts only the rows the join's own shop scope reaches", async () => {
    // The second read this replaces matched `account` and the shop's two forms as well as the ids, and
    // the join carries the same scope. Without it a row another shop's ledger holds would be counted
    // against this one the moment the two ever shared an id, which is a figure no reader could explain.
    const client = clientFor(
      [order(STRING_ORDER, "string")],
      [
        earning(STRING_ORDER, 45000),
        { ...earning(STRING_ORDER, 99000), shopId: "0123456789abcdef01234599" },
        { ...earning(STRING_ORDER, 77000), account: "platform" },
      ],
    );

    await expect(reservedRefundHoldMinorForShop(SHOP, client as never)).resolves.toBe(45000);
  });

  it("counts a ledger row stored in the other form from its order, both ways round", async () => {
    // The read this replaces matched every id in both forms unconditionally, so a row written as an
    // ObjectId under a string-keyed order was counted, and the mirror too. A join that matched only
    // the order's own form would drop both - the row 3396 shape one level down, and the figure would
    // read short by exactly the money the seller was asking about.
    const typedRowUnderStringOrder = clientFor(
      [order(STRING_ORDER, "string")],
      [earning(STRING_ORDER, 45000, "oid")],
    );
    await expect(reservedRefundHoldMinorForShop(SHOP, typedRowUnderStringOrder as never)).resolves.toBe(45000);

    const stringRowUnderTypedOrder = clientFor(
      [order(TYPED_ORDER, "oid")],
      [earning(TYPED_ORDER, 20000, "string")],
    );
    await expect(reservedRefundHoldMinorForShop(SHOP, stringRowUnderTypedOrder as never)).resolves.toBe(20000);
  });
});

// The pipeline's projection has to be the flat select's own keys. The ledger documents carry those
// columns at the top level, so a projection that named `_id` alone answers with an id and no figures -
// the shape of reply that made the typed re-read look necessary in the first place.
import { ORDER_LEDGER_SELECT, orderLedgerProjection } from "../../apps/order-service/src/utils/seller-ledger-write";

describe("the hold's order projection", () => {
  it("projects exactly the flat select's keys, one each", () => {
    const projection = orderLedgerProjection();
    expect(Object.values(ORDER_LEDGER_SELECT).every((flag) => flag === true)).toBe(true);
    expect(Object.keys(projection).sort()).toEqual(Object.keys(ORDER_LEDGER_SELECT).sort());
    expect(Object.values(projection).every((value) => value === 1)).toBe(true);
  });
});
