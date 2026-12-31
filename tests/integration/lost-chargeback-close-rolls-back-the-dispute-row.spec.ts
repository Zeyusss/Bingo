/**
 * Row 2301: the dispute record the lost-chargeback close writes must roll back with the loss.
 *
 * The unit case beside the fix proves the write is issued inside the transaction's callback. It
 * cannot prove the thing the fix is for - that a commit which fails leaves no record - because a
 * mock never commits and therefore never rolls back. This one runs the same handler against a
 * real replica set and makes a later write in the same transaction fail, then reads the store.
 *
 * The failing write is the seller's ledger, stubbed to throw: it is inside the same `$transaction`
 * as the loss and the dispute row, and it runs after both. Everything else is real - the order,
 * the collections, the driver's rollback.
 *
 * Needs a replica set, and the Node .nvmrc pins - the suite refuses any other unless the environment
 * says why, and that reason is printed on the run:
 *   ALLOW_UNSUPPORTED_NODE="no nvm on this box" STRIPE_SECRET_KEY=sk_test_dummy \
 *     node scripts/integration-with-mongo.js \
 *     tests/integration/lost-chargeback-close-rolls-back-the-dispute-row.spec.ts
 */
jest.mock("../../apps/order-service/src/utils/processRefund", () => ({
  // A bare state string, which is what `refundStateAtProvider` answers - `refundAtProvider` is the
  // wrapper that carries the provider's refund ids. The object shape this stub used to answer
  // matched none of the three strings the close compares against, so the close fell through to the
  // "nothing is live" arm without the stub ever standing in for the function it replaces; the arm
  // that treats an unreadable answer as "cannot tell" is what made the shape matter.
  refundStateAtProvider: jest.fn(async () => "none"),
  // The record has not caught up with the bank: the dispute row below says "open" and the provider
  // says the bank kept the money, which is the one arm that writes the dispute record.
  disputeStateAtProvider: jest.fn(async () => "lost"),
}));

jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
  syncSellerLedgerInTransaction: jest.fn(async () => {
    throw new Error("the seller's ledger write failed");
  }),
}));

process.env.DATABASE_URL = process.env.MONGO_TEST_URL;

const hexId = () =>
  Array.from({ length: 24 }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");

const DISPUTE_REASON =
  "A chargeback was opened on this payment. This order is held, and nothing moves on it, until the bank's decision is recorded.";

let prisma: any;
let closeLostChargeback: any;

const insert = async (collection: string, document: Record<string, unknown>) => {
  const result: any = await prisma.$runCommandRaw({ insert: collection, documents: [document] });
  if (result.n !== 1) throw new Error(`insert into ${collection} failed: ${JSON.stringify(result)}`);
};

const makeShop = async () => {
  const seller = hexId();
  const shop = hexId();
  const now = new Date();
  await insert("sellers", {
    _id: { $oid: seller },
    name: "Dispute Rollback Spec Seller",
    email: `dispute-rollback-${seller}@example.test`,
    phone_number: `+2001${seller.slice(0, 8)}`,
    country: "EG",
    password: "x",
    createdAt: { $date: now.toISOString() },
    updatedAt: { $date: now.toISOString() },
  });
  await insert("shops", {
    _id: { $oid: shop },
    name: `Dispute Rollback Shop ${shop.slice(0, 6)}`,
    slug: `dispute-rollback-${shop}`,
    category: [],
    address: "Cairo",
    socialLinks: [],
    sellerId: { $oid: seller },
    createdAt: { $date: now.toISOString() },
    updatedAt: { $date: now.toISOString() },
  });
  return { shopId: shop };
};

const makeOrder = async (shopId: string, disputeId: string) => {
  const id = hexId();
  const now = new Date();
  await insert("orders", {
    _id: { $oid: id },
    stateVersion: 0,
    shopId: { $oid: shopId },
    userId: { $oid: hexId() },
    products: [],
    total: 500,
    status: "Paid",
    paymentMethod: "Card",
    paymentIntentId: `pi_${id}`,
    platformFeeMinor: 5000,
    platformFeeRecordedAt: { $date: now.toISOString() },
    deliveryStatus: "Delivered",
    deliveredAt: { $date: "2026-11-25T10:00:00Z" },
    fundsHeldBy: "platform",
    isDeleted: false,
    refundStatus: "pending",
    refundedMinor: 0,
    refundOwedMinor: 20000,
    needsReconciliationAt: { $date: "2026-12-06T08:00:00Z" },
    reconciliationReason: DISPUTE_REASON,
    chargebackDisputeId: disputeId,
    createdAt: { $date: now.toISOString() },
    updatedAt: { $date: now.toISOString() },
  });
  return id;
};

const response = () => {
  const res: any = {};
  res.status = (code: number) => {
    res.code = code;
    return res;
  };
  res.json = (body: any) => {
    res.body = body;
    return res;
  };
  return res;
};

beforeAll(async () => {
  prisma = require("@packages/libs/prisma").default;
  await prisma.$connect();
  closeLostChargeback = require("../../apps/order-service/src/controllers/order/reconciliation")
    .closeLostChargeback;
}, 60000);

afterAll(async () => {
  await prisma.$disconnect();
});

it("leaves no dispute record when a later write in the same commit fails", async () => {
  const { shopId } = await makeShop();
  const disputeId = `dp_${hexId()}`;
  const orderId = await makeOrder(shopId, disputeId);
  // The record the close reads first, and it is behind the provider on purpose: "open" is what
  // sends the close to ask the bank, and "lost" is the answer that writes the row.
  await insert("chargeback_disputes", {
    _id: { $oid: hexId() },
    // `orderId` is an ObjectId column in the schema, so a raw insert has to write one: a plain
    // string here is a row Prisma never matches, and the case would then drive the close from no
    // record at all while its comment said it drove it from an open one.
    orderId: { $oid: orderId },
    disputeId,
    paymentIntentId: `pi_${orderId}`,
    state: "open",
    // `openedAt` is non-nullable with a schema default, and a raw insert bypasses that default: a
    // row without it makes Prisma's own upsert fail on the read-back, which is a fixture gap that
    // looks exactly like the close refusing.
    openedAt: { $date: new Date().toISOString() },
    decidedAt: { $date: new Date().toISOString() },
  });

  // The fixture row must be readable by the same client the handler uses, or this case would be
  // driving the close from no record at all and the null below would prove nothing.
  const fixture = await prisma.chargeback_disputes.findFirst({
    where: { orderId, disputeId },
    select: { state: true },
  });
  expect(fixture).toEqual({ state: "open" });

  const res = response();
  const next = jest.fn();
  await closeLostChargeback(
    {
      params: { orderId },
      body: { reason: "Stripe shows the dispute closed as lost", amountMinor: 50000 },
      user: { id: hexId(), role: "admin" },
      requestId: "req-dispute-rollback",
    },
    res,
    next,
  );

  // The close failed, and it says so rather than reporting a loss it did not record.
  expect(next).toHaveBeenCalled();
  // The failure is the one this case installs, so a close that failed earlier for its own reasons
  // cannot pass as a rollback.
  expect(String(next.mock.calls[0][0]?.message)).toContain("the seller's ledger write failed");
  expect(res.code ?? 500).toBeGreaterThanOrEqual(400);

  // The record is the thing under test. The close's write is an upsert keyed on
  // (orderId, disputeId), so on a row that already exists the failure mode is not a stray row but
  // an advanced one: the commit that would have written "lost" rolled back, so the record is still
  // the row it was. Before the fix this read answered "lost" on a close that failed.
  const recorded = await prisma.chargeback_disputes.findFirst({
    where: { orderId, disputeId },
    select: { state: true },
  });
  expect(recorded).toEqual({ state: "open" });
  const rows = await prisma.chargeback_disputes.count({ where: { orderId, disputeId } });
  expect(rows).toBe(1);

  // And the order is untouched: the stamp is still there, so the row is still the queue's to work.
  const order = await prisma.orders.findUnique({
    where: { id: orderId },
    select: { needsReconciliationAt: true, chargebackLostAt: true },
  });
  expect(order?.needsReconciliationAt).not.toBeNull();
  expect(order?.chargebackLostAt ?? null).toBeNull();
}, 60000);
