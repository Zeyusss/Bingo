// The four queries that filter an order by its payment method, driven against rows.
//
// The writers store a channel now (`card`, `cod`) and every row written before that carries the
// literal those queries used to match (`Credit Card`, `Cash on Delivery`). A predicate that matched
// only one of the two would go dark on half the collection with nothing to show for it: the
// undelivered digest and the seller's awaiting-shipment reminder would stop firing, the COD receipt
// sweep would stop confirming, and the stranded-cash repair would stop finding rows - all of them
// silently, because a query that matches nothing answers nothing.
//
// Each case drives one predicate against rows through the store, so leaving that one site on the old
// literal reds exactly that case.
import { prismaDouble } from "../helpers/prisma-double";
import { undeliveredCardWhere, awaitingShipmentCardWhere } from "../../apps/order-service/src/jobs/lifecycle-alert-filters";
import { receiptSweepWhere } from "../../apps/order-service/src/utils/receipt-reminder-filters";
import { sellerLedgerStrandedCashWhere } from "../../apps/order-service/src/utils/seller-ledger-repair-filters";

const DAY = 24 * 60 * 60 * 1000;
const now = Date.parse("2026-12-21T12:00:00.000Z");
const old = new Date(now - 9 * DAY);

const SCHEMA = {
  orders: [
    "id",
    "status",
    "paymentMethod",
    "isDeleted",
    "createdAt",
    "deliveryStatus",
    "deliveredAt",
    "deliveryDisputedAt",
    "cashRemittedAt",
    "deliveryConfirmReminderSentAt",
  ],
};

const base = {
  status: "Paid",
  isDeleted: false,
  createdAt: old,
  deliveryStatus: "Ordered",
};

const idsMatching = async (where: any, rows: any[]) => {
  const db = prismaDouble(SCHEMA, { orders: rows });
  const found = await db.client.orders.findMany({ where });
  return found.map((row: any) => row.id).sort();
};

describe("a card query matches a row whichever spelling it carries", () => {
  it("the undelivered digest", async () => {
    const rows = [
      { ...base, id: "canonical", paymentMethod: "card" },
      { ...base, id: "legacy", paymentMethod: "Credit Card" },
      { ...base, id: "cash", paymentMethod: "cod" },
    ];
    expect(await idsMatching(undeliveredCardWhere(now), rows)).toEqual(["canonical", "legacy"]);
  });

  it("the seller's awaiting-shipment reminder", async () => {
    const rows = [
      { ...base, id: "canonical", paymentMethod: "card" },
      { ...base, id: "legacy", paymentMethod: "Credit Card" },
      { ...base, id: "cash", paymentMethod: "cod" },
    ];
    expect(await idsMatching(awaitingShipmentCardWhere(now), rows)).toEqual(["canonical", "legacy"]);
  });
});

describe("a cash query matches a row whichever spelling it carries", () => {
  const delivered = {
    status: "Pending",
    isDeleted: false,
    deliveryStatus: "Delivered",
    deliveredAt: old,
    deliveryConfirmReminderSentAt: old,
  };

  it("the receipt sweep", async () => {
    const rows = [
      { ...delivered, id: "canonical", paymentMethod: "cod" },
      { ...delivered, id: "legacy", paymentMethod: "Cash on Delivery" },
      { ...delivered, id: "card", paymentMethod: "card" },
    ];
    expect(await idsMatching(receiptSweepWhere(), rows)).toEqual(["canonical", "legacy"]);
  });

  it("the stranded-cash repair", async () => {
    const rows = [
      { ...delivered, id: "canonical", paymentMethod: "cod" },
      { ...delivered, id: "legacy", paymentMethod: "Cash on Delivery" },
      { ...delivered, id: "card", paymentMethod: "card" },
    ];
    expect(await idsMatching(sellerLedgerStrandedCashWhere(new Date(now)), rows)).toEqual([
      "canonical",
      "legacy",
    ]);
  });
});
