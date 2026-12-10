/**
 * The dispute close sweep, against a real database.
 *
 * Row 1523's claim commits a closed dispute's decision on the dispute row before the order
 * writes that decision gates. A process that dies in that window runs no catch and no retry,
 * and leaves a decided row over orders nobody touched. The sweep completes those writes, and
 * the two questions that only a real store can answer are:
 *
 *   1. does "decided with ordersWrittenAt null" select the crash and nothing else - in
 *      particular not a row decided before the column existed, whose marker is absent
 *      rather than null;
 *   2. does the sweep leave the payment in the same state the handler's own writes leave it,
 *      compared document to document rather than asserted one field at a time.
 *
 * Needs a replica set:
 *   MONGO_TEST_URL='mongodb://localhost:27017/bingo_test?replicaSet=rs0&directConnection=true' npm run test:integration
 */
process.env.DATABASE_URL = process.env.MONGO_TEST_URL;

const hexId = () =>
  Array.from({ length: 24 }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");

let prisma: any;
let writeDisputeToOrders: any;
let completeDecidedDisputeWrites: any;
let DISPUTE_SWEEP_GRACE_MS: number;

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
    name: "Dispute Sweep Spec Seller",
    email: `dispute-sweep-${seller}@example.test`,
    phone_number: `+2001${seller.slice(0, 8)}`,
    country: "EG",
    password: "x",
    createdAt: { $date: now.toISOString() },
    updatedAt: { $date: now.toISOString() },
  });
  await insert("shops", {
    _id: { $oid: shop },
    name: `Dispute Sweep Spec Shop ${shop.slice(0, 6)}`,
    slug: `dispute-sweep-${shop}`,
    category: [],
    address: "Cairo",
    socialLinks: [],
    sellerId: { $oid: seller },
    createdAt: { $date: now.toISOString() },
    updatedAt: { $date: now.toISOString() },
  });
  return { shopId: shop };
};

/** A paid, delivered order with nothing of a dispute on it yet. */
const makeOrder = async (shopId: string) => {
  const id = hexId();
  const now = new Date();
  await insert("orders", {
    _id: { $oid: id },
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
    refundedMinor: 0,
    createdAt: { $date: now.toISOString() },
    updatedAt: { $date: now.toISOString() },
  });
  return id;
};

/** The row a claim leaves behind when the process dies before the order writes. */
const makeCrashRow = async (input: {
  orderId: string;
  disputeId: string;
  paymentIntentId: string;
  state?: string;
  /** false writes the row with the marker absent, the way a pre-deploy row looks. */
  withMarker?: boolean;
}) => {
  const decidedAt = new Date(Date.now() - DISPUTE_SWEEP_GRACE_MS - 60_000);
  const document: Record<string, any> = {
    _id: { $oid: hexId() },
    orderId: { $oid: input.orderId },
    disputeId: input.disputeId,
    paymentIntentId: input.paymentIntentId,
    state: input.state ?? "lost",
    providerAmountMinor: 25000,
    openedAt: { $date: decidedAt.toISOString() },
    decidedAt: { $date: decidedAt.toISOString() },
    updatedAt: { $date: decidedAt.toISOString() },
  };
  if (input.withMarker !== false) document.ordersWrittenAt = null;
  await insert("chargeback_disputes", document);
};

/** The fields these writes touch, which is what two paths have to agree on. */
const orderState = (order: any) => ({
  reconciliationReason: order.reconciliationReason ?? null,
  reconciliationKind: order.reconciliationKind ?? null,
  stamped: order.needsReconciliationAt instanceof Date,
  // Whether the stamp carries a dispute id, not which one: the two paths decide different
  // disputes on purpose, and a comparison of the ids would be comparing the fixture.
  carriesTheDisputeId: typeof order.chargebackDisputeId === "string",
  chargebackLostAt: order.chargebackLostAt ?? null,
  chargebackLostMinor: order.chargebackLostMinor ?? null,
  refundStatus: order.refundStatus ?? null,
});

const readOrder = (id: string) => prisma.orders.findUnique({ where: { id } });
const readRow = (orderId: string, disputeId: string) =>
  prisma.chargeback_disputes.findFirst({ where: { orderId, disputeId } });

const sweep = (over: Record<string, any> = {}) =>
  completeDecidedDisputeWrites({
    db: prisma,
    // The queue is redis and neither case here is about it: what is compared is the store.
    queue: async (record: any) => record,
    settle: async () => {},
    log: { error: () => {}, info: () => {}, warning: () => {} },
    ...over,
  });

beforeAll(async () => {
  prisma = require("@packages/libs/prisma").default;
  await prisma.$connect();
  // The claim's conditional write is keyed by this, and a duplicate here would make two rows
  // for one dispute - the shape the ledger cannot tell apart.
  await prisma.$runCommandRaw({
    createIndexes: "chargeback_disputes",
    indexes: [{ key: { orderId: 1, disputeId: 1 }, name: "orderId_1_disputeId_1", unique: true }],
  });
  ({ writeDisputeToOrders } = require("../../apps/order-service/src/utils/chargeback-order-writes"));
  ({ completeDecidedDisputeWrites, DISPUTE_SWEEP_GRACE_MS } = require(
    "../../apps/order-service/src/utils/chargeback-close-sweep",
  ));
}, 60000);

afterAll(async () => {
  await prisma.$disconnect();
});

it("leaves the payment where the handler's own writes leave it, compared document to document", async () => {
  const { shopId } = await makeShop();
  // Two orders on two payments, identical except for the path that finishes them.
  const handledOrderId = await makeOrder(shopId);
  const sweptOrderId = await makeOrder(shopId);
  const handled = await readOrder(handledOrderId);
  const swept = await readOrder(sweptOrderId);
  const now = new Date();

  // The handler's clean run: the writes its closed arm makes after the claim, then the marker.
  await writeDisputeToOrders({
    db: prisma,
    intentId: handled.paymentIntentId,
    disputeId: "dp_clean",
    disputeState: "lost",
    won: false,
    now,
    disputedOrders: [handled],
    writeDisputeRow: false,
    providerAmountMinor: 25000,
    logger: { error: () => {}, info: () => {}, warning: () => {} },
  });
  await prisma.chargeback_disputes.updateMany({
    where: {
      disputeId: "dp_clean",
      orderId: { in: [handledOrderId] },
      state: "lost",
      ordersWrittenAt: null,
    },
    data: { ordersWrittenAt: now },
  });

  // The crash, then the sweep.
  await makeCrashRow({
    orderId: sweptOrderId,
    disputeId: "dp_crash",
    paymentIntentId: swept.paymentIntentId,
  });
  const before = await readOrder(sweptOrderId);
  expect(before.needsReconciliationAt ?? null).toBeNull();
  expect(before.refundStatus ?? null).toBeNull();
  // Red before green: this is the crash, and the two payments do not agree yet. What makes
  // them agree is the sweep, not the fixture.
  expect(orderState(before)).not.toEqual(orderState(await readOrder(handledOrderId)));

  const result = await sweep({ now });
  expect(result.problem).toBeNull();
  expect(result.completed).toContainEqual({ orderId: sweptOrderId, disputeId: "dp_crash", blocked: 1 });

  // The comparison, not an assertion about one field: whatever the handler's writes leave on
  // its order, the sweep's writes leave on theirs.
  expect(orderState(await readOrder(sweptOrderId))).toEqual(orderState(await readOrder(handledOrderId)));

  // And the row it finished says so, without having been decided again.
  const row = await readRow(sweptOrderId, "dp_crash");
  expect(row.state).toBe("lost");
  expect(row.providerAmountMinor).toBe(25000);
  expect(row.ordersWrittenAt).toBeInstanceOf(Date);
  expect(row.decidedAt).toBeInstanceOf(Date);
}, 60000);

it("does not select a decided row whose marker is absent, which is every row from before the column", async () => {
  const { shopId } = await makeShop();
  const orderId = await makeOrder(shopId);
  const order = await readOrder(orderId);
  await makeCrashRow({
    orderId,
    disputeId: "dp_legacy",
    paymentIntentId: order.paymentIntentId,
    withMarker: false,
  });

  const result = await sweep();

  expect(result.completed.filter((row: any) => row.disputeId === "dp_legacy")).toEqual([]);
  // The row is history, not a crash. Prisma reports an absent field as null, so the read-back
  // cannot tell the two apart - the selection is what these two assertions prove: nothing was
  // completed for it, and its order was not written.
  const row = await readRow(orderId, "dp_legacy");
  expect(row.ordersWrittenAt ?? null).toBeNull();
  const after = await readOrder(orderId);
  expect(after.needsReconciliationAt ?? null).toBeNull();
  expect(after.refundStatus ?? null).toBeNull();
  // And the run says it saw it: the count that can see an absent field is the only thing that
  // separates "history, skipped on purpose" from "no decided row was waiting". On a real
  // client, because isSet is the filter here and a mock cannot prove Prisma accepts it.
  expect(result.legacy).toBeGreaterThanOrEqual(1);
  expect(result.completed.length).toBe(0);
}, 60000);

it("completes a crash once when the sweep runs twice, and leaves one loss on the order", async () => {
  const { shopId } = await makeShop();
  const orderId = await makeOrder(shopId);
  const order = await readOrder(orderId);
  await makeCrashRow({
    orderId,
    disputeId: "dp_twice",
    paymentIntentId: order.paymentIntentId,
  });

  const first = await sweep();
  const afterFirst = await readOrder(orderId);
  const second = await sweep();
  const afterSecond = await readOrder(orderId);

  expect(first.completed.filter((row: any) => row.disputeId === "dp_twice")).toHaveLength(1);
  // The marker is what makes the second run find nothing, so the money is not moved twice.
  expect(second.completed.filter((row: any) => row.disputeId === "dp_twice")).toEqual([]);
  expect(orderState(afterSecond)).toEqual(orderState(afterFirst));
}, 60000);
