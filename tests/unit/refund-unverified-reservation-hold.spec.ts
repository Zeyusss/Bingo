/**
 * The reservation hold, and the status that used to fall out of it.
 *
 * `refundedMinor` is written when a refund is committed, and the wallet holds the
 * seller's share of it out of `availableMinor` until the reversal is written, because
 * until then the money is spoken for. The population of that hold is selected by
 * `RESERVATION_REFUND_STATES`, so a refund status outside the list keeps the committed
 * figure on the order and releases the hold at the same time - the seller can withdraw
 * money a reversal will take back.
 *
 * The fake client below filters on the `in` list it is given rather than returning every
 * fixture. That is the whole point: a fake that ignored the where clause would keep this
 * spec green with the status removed from the list, which is the class of green test this
 * file exists to avoid.
 */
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
const ORDER = "0123456789abcdef01234567";
const MATURED = new Date("2026-12-01T00:00:00Z");

// The stored document: `orders.id` is `@map("_id")`, so the row carries `_id` and no `id`.
const order = (refundStatus: string) => ({
  _id: { $oid: ORDER },
  shopId: SHOP,
  status: "Paid",
  isDeleted: false,
  paymentMethod: "Card",
  total: 500,
  platformFeeMinor: 5000,
  // The committed refund, in minor units: 500.00. The status is the only thing that
  // changes between the cases below.
  refundedMinor: 50000,
  refundStatus,
  deliveryStatus: "Delivered",
  deliveredAt: MATURED,
  deliveryConfirmedAt: MATURED,
});

// What the order has already put in the wallet: 450.00 of earning, released.
const rows = [
  {
    account: "seller",
    shopId: SHOP,
    orderId: ORDER,
    entryType: SELLER_ENTRY.earning,
    direction: "credit",
    amountMinor: 45000,
    availableAt: MATURED,
  },
];

const clientFor = (refundStatus: string) => {
  const orders = [order(refundStatus)];
  return {
    orders: {
      // The hold reads the shop's order ids through the raw pipeline first, because `shopId` holds
      // both an ObjectId and a plain string, and then re-reads those orders through the typed
      // select. A double that answers only findMany by shopId answers the read this cut removed:
      // the ids come back empty, the hold is zero, and the case passes over nothing.
      // The states are in the pipeline's own $match now, not in the typed read, so this answers
      // the match it is given rather than every row the shop holds.
      aggregateRaw: async ({ pipeline }: any = {}) => {
        const states = pipeline?.[0]?.$match?.refundStatus?.$in;
        return orders
          .filter((row) => (Array.isArray(states) ? states.includes(row.refundStatus) : true))
          // The row through the projection it was given, with the `_id` the collection adds: the
          // function reads these columns from this reply rather than re-reading the collection.
          .map((row) => projectRow(row, pipeline ?? []));
      },
      findMany: async ({ where }: any) => {
        const ids = where?.id?.in;
        return orders.filter((row) => {
          if (Array.isArray(ids) && !ids.map(String).includes(String(row._id))) return false;
          if (where?.shopId && row.shopId !== where.shopId) return false;
          const list = where?.refundStatus?.in;
          // The list decides the population, exactly as the query does.
          return Array.isArray(list) ? list.includes(row.refundStatus) : true;
        });
      },
    },
    // The hold reads the rows on the raw path, because `shopId` is an `@db.ObjectId` column that
    // holds the plain string as well and a typed filter can only match one of the two forms.
    // This double answers the pipeline it is given rather than the call the test imagined: the
    // match is applied to the same rows the typed read would have seen.
    ledger_entries: {
      aggregateRaw: async ({ pipeline }: any) => {
        const match = pipeline?.[0]?.$match ?? {};
        return rows
          .filter((row) => {
            const shopMatch = match.shopId?.$in ?? [];
            if (shopMatch.length > 0 && !shopMatch.some((form: any) => (form?.$oid ?? form) === row.shopId)) return false;
            const orderMatch = match.orderId?.$in ?? [];
            if (orderMatch.length > 0 && !orderMatch.some((form: any) => (form?.$oid ?? form) === row.orderId)) return false;
            return true;
          })
          .map((row) => ({
            orderId: { $oid: row.orderId },
            entryType: row.entryType,
            direction: row.direction,
            amountMinor: row.amountMinor,
            availableAt: row.availableAt ? { $date: row.availableAt.toISOString() } : null,
          }));
      },
    },
  };
};

const holdFor = (refundStatus: string) =>
  reservedRefundHoldMinorForShop(SHOP, clientFor(refundStatus));

describe("the reservation hold", () => {
  it("holds the seller's share of a refund the provider could not be read", async () => {
    // 450.00 earned and released, and a 500.00 refund committed whose outcome nobody
    // knows yet. The share is held: the reversal will take it back whichever way the
    // provider answers.
    expect(await holdFor("unverified")).toBe(45000);
  });

  it("holds it exactly as it holds a refund already in the queue", async () => {
    // The three states a person or the sweep is still working on. Equality rather than a
    // number per state: what is being pinned is that "unverified" is in the same
    // population, not a second rule for it.
    const unverified = await holdFor("unverified");
    expect(unverified).toBe(await holdFor("manual"));
    expect(unverified).toBe(await holdFor("manual_pending"));
    expect(unverified).toBe(await holdFor("pending"));
  });

  it("holds nothing once the refund has settled", async () => {
    // A settled refund is out of the reservation population on purpose: the reversal row
    // is the record of it then, and holding twice would take the money twice.
    expect(await holdFor("refunded")).toBe(0);
  });
});

// The hold has to see the shop's rows whichever id form they hold.
//
// `ledger_entries.shopId` is an `@db.ObjectId` column, and live rows hold the plain string as
// well: two orders in the scratch database carry a string `shopId` with ObjectId ledger rows, a
// matured earning of 7,200 among them. A typed read casts the value it is given to an ObjectId and
// answers "no rows" for the other form - and on this read that does not make a guard stricter, it
// makes it permissive. The hold counts nothing, the matured-net guard fires, and the seller's
// available figure reads as money nobody has reserved against a refund.
//
// This double models exactly that: the typed read answers nothing, because a cast ObjectId matches
// no row stored as a string, and the raw both-types match answers the rows.
describe("the hold, when the shop's rows hold the other id form", () => {
  it("counts the rows a typed read would miss, and holds the seller's share", async () => {
    const client = {
      orders: {
        // The order ids now come from the raw pipeline, which is the whole point of this case: the
        // typed read below it is handed those ids rather than the shop column.
        // The row itself, because the pipeline now projects the columns and the hold reads them from
        // this reply: an id alone would be a reply the client no longer makes.
        aggregateRaw: async () => [order("pending")],
        findMany: async () => [order("pending")],
      },
      ledger_entries: {
        // What the database answers a typed read whose filter was cast to the other type.
        findMany: async () => [],
        aggregateRaw: async () => [
          { orderId: { $oid: ORDER }, entryType: SELLER_ENTRY.earning, direction: "credit", amountMinor: 45000, availableAt: { $date: MATURED.toISOString() } },
        ],
      },
    };

    // 450.00 of the seller's share, held - not zero, which is what the hold answered before the
    // match covered both forms.
    expect(await reservedRefundHoldMinorForShop(SHOP, client as any)).toBe(45000);
  });
});
