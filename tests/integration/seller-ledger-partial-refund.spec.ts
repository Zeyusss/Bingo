// Regression test: the repair pass must reverse a settled partial refund whose
// order document carries no `refundStatus` key, which is the shape the real
// refund path writes (checkout never writes the field; recordRefundedMinor with
// moneyMoved: true only moves refundedMinor). A partial refund never sets the
// order's status, so this is the only arm that can see those rows.
import { randomBytes } from "crypto";

const url = process.env.MONGO_TEST_URL ?? "";
process.env.STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY ?? "sk_test_probe";
let prisma: any, syncSellerLedgerForOrder: any, repairSellerLedger: any, recordRefundedMinor: any, syncSellerLedgerInTransaction: any;
const hexId = () => randomBytes(12).toString("hex");
const insert = async (c: string, d: Record<string, unknown>) => { const r: any = await prisma.$runCommandRaw({ insert: c, documents: [d] }); if (r.n !== 1) throw new Error(JSON.stringify(r)); };

async function buildPartialCardRefund(withRefundStatusKey: boolean) {
  const seller = hexId(), shop = hexId(), orderId = hexId(), now = new Date();
  await insert("sellers", { _id: { $oid: seller }, name: "P", email: `p26-${seller}@example.test`, phone_number: `+2001${seller.slice(0, 8)}`, country: "EG", password: "x", createdAt: { $date: now.toISOString() }, updatedAt: { $date: now.toISOString() } });
  await insert("shops", { _id: { $oid: shop }, name: "P", slug: `p26-${shop}`, category: [], address: "Cairo", socialLinks: [], sellerId: { $oid: seller }, createdAt: { $date: now.toISOString() }, updatedAt: { $date: now.toISOString() } });
  const doc: Record<string, unknown> = { _id: { $oid: orderId }, stateVersion: 0, shopId: { $oid: shop }, userId: { $oid: hexId() }, products: [], total: 500, status: "Paid", paymentMethod: "Card", platformFeeMinor: 5000, fundsHeldBy: "platform", deliveryStatus: "Delivered", isDeleted: false, deliveredAt: { $date: "2026-11-25T10:00:00Z" }, createdAt: { $date: now.toISOString() }, updatedAt: { $date: now.toISOString() } };
  if (withRefundStatusKey) doc.refundStatus = null;
  await insert("orders", doc);
  await syncSellerLedgerForOrder(orderId);
  await prisma.$transaction(async (tx: any) => { await recordRefundedMinor({ tx, orderId, amountMinor: 10000, orderTotalMinor: 50000, moneyMoved: true }); });
  return orderId;
}

const reversals = (orderId: string) => prisma.ledger_entries.findMany({ where: { orderId, entryType: "sale_reversal" }, select: { direction: true, amountMinor: true } });

beforeAll(async () => {
  process.env.DATABASE_URL = url;
  prisma = require("@packages/libs/prisma").default;
  // The reviewer's harness dropped the database here, on a box it owned. This runs
  // beside the other integration specs against one shared test database, so it does
  // not drop theirs: every order below carries a fresh random id and every read is
  // scoped to it, which is all the isolation the cases need.
  await prisma.$runCommandRaw({ createIndexes: "ledger_entries", indexes: [{ key: { idempotencyKey: 1 }, name: "idempotencyKey_1", unique: true }] });
  const w = require("../../apps/order-service/src/utils/seller-ledger-write");
  syncSellerLedgerForOrder = w.syncSellerLedgerForOrder;
  syncSellerLedgerInTransaction = w.syncSellerLedgerInTransaction;
  repairSellerLedger = require("../../apps/order-service/src/jobs/seller-ledger-repair.job").repairSellerLedger;
  recordRefundedMinor = require("../../apps/order-service/src/utils/order-refund-record").recordRefundedMinor;
});
afterAll(async () => { if (prisma) await prisma.$disconnect(); });

it("reverses a settled partial refund on an order with no refundStatus field", async () => {
  const absent = await buildPartialCardRefund(false);
  const raw: any = await prisma.$runCommandRaw({ find: "orders", filter: { _id: { $oid: absent } }, projection: { refundStatus: 1, refundedMinor: 1 } });
  expect(Object.prototype.hasOwnProperty.call(raw.cursor.firstBatch[0], "refundStatus")).toBe(false);
  expect(raw.cursor.firstBatch[0].refundedMinor).toBe(10000);

  await repairSellerLedger();

  const rows = await reversals(absent);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toEqual({ direction: "debit", amountMinor: 9000 });
});

it("reverses a settled partial refund whose order carries an explicit null", async () => {
  const explicitNull = await buildPartialCardRefund(true);
  await repairSellerLedger();
  const rows = await reversals(explicitNull);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toEqual({ direction: "debit", amountMinor: 9000 });
});

/**
 * The interaction that decides whether the clear route's sync is safe: the repair sweep writes a
 * reversal too, and it keys its row on the sequence rather than on an event id. Two keys for one
 * refund would be a seller debited twice.
 *
 * It cannot be, because the amount is not the key: the writer prices the reversal as
 * `credited - reversed - earning` over every reversal row on the order, whatever key wrote it. So
 * whichever path lands second finds nothing owed. This case drives both against one order and
 * asserts the row count, the keys and the balance, rather than the reasoning.
 */
async function buildFullCardRefund() {
  const seller = hexId(), shop = hexId(), orderId = hexId(), now = new Date();
  await insert("sellers", { _id: { $oid: seller }, name: "P", email: `p27-${seller}@example.test`, phone_number: `+2002${seller.slice(0, 8)}`, country: "EG", password: "x", createdAt: { $date: now.toISOString() }, updatedAt: { $date: now.toISOString() } });
  await insert("shops", { _id: { $oid: shop }, name: "P", slug: `p27-${shop}`, category: [], address: "Cairo", socialLinks: [], sellerId: { $oid: seller }, createdAt: { $date: now.toISOString() }, updatedAt: { $date: now.toISOString() } });
  await insert("orders", { _id: { $oid: orderId }, stateVersion: 0, shopId: { $oid: shop }, userId: { $oid: hexId() }, products: [], total: 500, status: "Paid", paymentMethod: "Card", platformFeeMinor: 5000, fundsHeldBy: "platform", deliveryStatus: "Delivered", isDeleted: false, deliveredAt: { $date: "2026-11-25T10:00:00Z" }, createdAt: { $date: now.toISOString() }, updatedAt: { $date: now.toISOString() } });
  await syncSellerLedgerForOrder(orderId);
  // The clear route's own write: the refund on the order's record, then the sync that goes with it.
  await prisma.$transaction(async (tx: any) => {
    await tx.orders.updateMany({ where: { id: orderId }, data: { status: "Cancelled", refundStatus: "refunded", refundedMinor: 50000 } });
    await syncSellerLedgerInTransaction(orderId, tx, { refundEventId: "reconciliation-refunded-in-full" });
  });
  return { orderId, shopId: shop };
}

const ledgerRows = (orderId: string) =>
  prisma.ledger_entries.findMany({
    where: { orderId },
    select: { entryType: true, direction: true, amountMinor: true, idempotencyKey: true },
    orderBy: { idempotencyKey: "asc" },
  });

it("writes one reversal for a refund the clear records and the sweep then visits", async () => {
  const { orderId, shopId } = await buildFullCardRefund();

  const afterClear = await ledgerRows(orderId);
  const reversalsAfterClear = afterClear.filter((row: any) => row.entryType === "sale_reversal");
  expect(reversalsAfterClear).toHaveLength(1);
  expect(reversalsAfterClear[0]).toMatchObject({ direction: "debit", amountMinor: 45000 });
  expect(reversalsAfterClear[0].idempotencyKey).toBe(
    `order:${orderId}:reversal:reconciliation-refunded-in-full`,
  );

  // The sweep, on the same order, which is the case a second key would debit twice.
  await repairSellerLedger();

  const afterSweep = await ledgerRows(orderId);
  expect(afterSweep).toEqual(afterClear);
  expect(afterSweep.filter((row: any) => row.entryType === "sale_reversal")).toHaveLength(1);

  // One balance change, read from the rows the balance is a sum over.
  const shopRows: any[] = await prisma.ledger_entries.findMany({
    where: { shopId },
    select: { entryType: true, direction: true, amountMinor: true },
  });
  const balance = shopRows.reduce(
    (sum, row) => sum + (row.direction === "credit" ? row.amountMinor : -row.amountMinor),
    0,
  );
  // The sale earned 45000 and the refund took exactly that back: nothing is left on this order.
  expect(balance).toBe(0);
});
