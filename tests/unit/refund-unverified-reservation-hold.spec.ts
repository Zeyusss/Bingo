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

const SHOP = "0123456789abcdef01234568";
const ORDER = "0123456789abcdef01234567";
const MATURED = new Date("2026-12-01T00:00:00Z");

const order = (refundStatus: string) => ({
  id: ORDER,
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
      findMany: async ({ where }: any) =>
        orders.filter((row) => {
          if (where?.shopId && row.shopId !== where.shopId) return false;
          const list = where?.refundStatus?.in;
          // The list decides the population, exactly as the query does.
          return Array.isArray(list) ? list.includes(row.refundStatus) : true;
        }),
    },
    ledger_entries: {
      findMany: async ({ where }: any) =>
        rows.filter(
          (row) =>
            (!where?.shopId || row.shopId === where.shopId) &&
            (!where?.orderId?.in || where.orderId.in.includes(row.orderId)),
        ),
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
