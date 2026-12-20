// The reserved-refund hold, driven end to end over both shop-id forms - the outcome, not the mechanism.
//
// `orders.shopId` is `@db.ObjectId` and live rows hold the plain string as well, so a hold that finds
// its orders through one form only is blind to the other half of the shop. That is the defect the money
// reviewer filed as row 3396, and the fix for it is in flight: the typed re-read the hold used to do is
// being replaced by a raw read through one projection source. A case that pinned the pipeline's shape
// or the typed select would pin the implementation that is changing tonight - and, if it landed first,
// would pin the defect as the design.
//
// So this drives the two populations and asserts the figure each one holds:
// - a shop whose orders are keyed the string way is held for their matured earnings;
// - a shop whose orders are keyed the ObjectId way is held at today's figure.
//
// The double reads the argument it is given, because that is the only way a double can tell a read that
// covers both forms from one that covers a single form: it models the column's own behaviour - a match
// on the plain string reaches the string-keyed row, a match on `{ $oid }` reaches the typed one, and the
// `$in` over both reaches both. A double that answered every row regardless would keep this case green
// with the shop scope narrowed, which is the class of green test this file exists to avoid.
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

const earning = (orderId: string, amountMinor: number) => ({
  account: "seller",
  shopId: SHOP,
  orderId,
  entryType: SELLER_ENTRY.earning,
  direction: "credit",
  amountMinor,
  availableAt: MATURED,
});

// What a match on `shopId` reaches, given how the row stored it: the plain string only when the match
// names the plain string (or both), the `$oid` form only when the match names it (or both).
const formOf = (shopId: unknown): KeyForm =>
  typeof shopId === "object" && shopId !== null && "$oid" in (shopId as Record<string, unknown>) ? "oid" : "string";

const matchReaches = (match: unknown, form: KeyForm): boolean => {
  const wanted = JSON.stringify(match);
  if (wanted === JSON.stringify({ $in: [{ $oid: SHOP }, SHOP] })) return true;
  if (wanted === JSON.stringify(SHOP)) return form === "string";
  if (wanted === JSON.stringify({ $oid: SHOP })) return form === "oid";
  return false;
};

const clientFor = (orders: Array<ReturnType<typeof order>>, ledger: Array<ReturnType<typeof earning>>) => ({
  orders: {
    aggregateRaw: async ({ pipeline }: any = {}) => {
      const match = pipeline?.[0]?.$match ?? {};
      const states = match.refundStatus?.$in;
      return orders
        .filter((row) => matchReaches(match.shopId, formOf(row.shopId)))
        .filter((row) => (Array.isArray(states) ? states.includes(row.refundStatus) : true))
        // The row through the projection it was given: an id alone would be a reply the client no
        // longer makes, and every column regardless of the pipeline would be a reply that cannot
        // catch the projection going back to `{ _id: 1 }`.
        .map((row) => projectRow(row, pipeline ?? []));
    },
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
  ledger_entries: {
    aggregateRaw: async ({ pipeline }: any = {}) => {
      const ids = pipeline?.[0]?.$match?.orderId?.$in;
      const named = Array.isArray(ids)
        ? ids.map((value: any) => String(value?.$oid ?? value))
        : null;
      return ledger
        .filter((row) => !named || named.includes(String(row.orderId)))
        .map((row) => ({
          orderId: { $oid: String(row.orderId) },
          entryType: row.entryType,
          direction: row.direction,
          amountMinor: row.amountMinor,
          availableAt: { $date: MATURED.toISOString() },
        }));
    },
    findMany: async () => [],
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
