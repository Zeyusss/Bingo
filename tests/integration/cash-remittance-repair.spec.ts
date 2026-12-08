/**
 * The cash remittance claim, and what the state looks like when the ledger write
 * after it fails.
 *
 * Built from the reviewer's probe: it drives the real route twice against a real
 * mongod and mocks only the ledger write. The probe measured the defect - the first
 * call answered 200 with the remittance recorded and no row, and the second call was
 * refused by the claim's guard, so the seller's whole COD earning was gone for good.
 * This is the same rig with the assertions the fix has to meet: the failure is
 * reported rather than reported as success, the state is re-enterable, and the retry
 * writes exactly one row.
 */
const url = process.env.MONGO_TEST_URL ?? "";
process.env.STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY ?? "sk_test_probe";

jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => {
  const actual = jest.requireActual("../../apps/order-service/src/utils/seller-ledger-write");
  const state = { failNext: 0 };
  return {
    ...actual,
    __ledgerState: state,
    syncSellerLedgerForOrder: jest.fn(async (orderId: string) => {
      if (state.failNext > 0) {
        state.failNext -= 1;
        throw new Error("the ledger write failed");
      }
      return actual.syncSellerLedgerForOrder(orderId);
    }),
  };
});

let prisma: any;
let recordCashRemittance: any;
let repairSellerLedger: any;
let ledgerState: { failNext: number };

const hexId = () =>
  Array.from({ length: 24 }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");

const insert = async (collection: string, document: Record<string, unknown>) => {
  const res: any = await prisma.$runCommandRaw({ insert: collection, documents: [document] });
  if (res.n !== 1) throw new Error(`insert into ${collection} failed: ${JSON.stringify(res)}`);
};

const makeShop = async () => {
  const seller = hexId();
  const shop = hexId();
  const now = new Date();
  await insert("sellers", {
    _id: { $oid: seller }, name: "Repair Seller", email: `r17-${seller}@example.test`,
    phone_number: `+2001${seller.slice(0, 8)}`, country: "EG", password: "x",
    createdAt: { $date: now.toISOString() }, updatedAt: { $date: now.toISOString() },
  });
  await insert("shops", {
    _id: { $oid: shop }, name: `Repair Shop ${shop.slice(0, 6)}`, slug: `r17-${shop}`,
    category: [], address: "Cairo", socialLinks: [], sellerId: { $oid: seller },
    createdAt: { $date: now.toISOString() }, updatedAt: { $date: now.toISOString() },
  });
  return { seller, shop };
};

const makeCashOrder = async (shopId: string, extra: Record<string, unknown> = {}) => {
  const orderId = hexId();
  const now = new Date();
  await insert("orders", {
    _id: { $oid: orderId }, shopId: { $oid: shopId }, userId: { $oid: hexId() }, products: [],
    total: 500, status: "Paid", paymentMethod: "Cash on Delivery", platformFeeMinor: 5000,
    deliveryStatus: "Delivered", isDeleted: false,
    deliveredAt: { $date: "2026-11-25T10:00:00Z" },
    createdAt: { $date: now.toISOString() }, updatedAt: { $date: now.toISOString() },
    ...extra,
  });
  return orderId;
};

const callRoute = async (orderId: string) => {
  const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
  const next = jest.fn();
  await recordCashRemittance(
    { params: { orderId }, user: { id: hexId(), role: "admin" } } as any,
    res,
    next,
  );
  return {
    status: res.status.mock.calls[0]?.[0],
    body: res.json.mock.calls[0]?.[0],
    next,
  };
};

const rowsFor = async (orderId: string) =>
  (await prisma.ledger_entries.findMany({
    where: { orderId },
    select: { entryType: true, direction: true, amountMinor: true, idempotencyKey: true },
  })) as any[];

beforeAll(async () => {
  if (!/replicaSet|mongodb\+srv/.test(url)) throw new Error("need a replica set in MONGO_TEST_URL");
  process.env.DATABASE_URL = url;
  prisma = require("@packages/libs/prisma").default;
  await prisma.$runCommandRaw({
    createIndexes: "ledger_entries",
    indexes: [{ key: { idempotencyKey: 1 }, name: "idempotencyKey_1", unique: true }],
  });
  recordCashRemittance = require("../../apps/order-service/src/controllers/order/wallet").recordCashRemittance;
  repairSellerLedger = require("../../apps/order-service/src/jobs/seller-ledger-repair.job").repairSellerLedger;
  ledgerState = require("../../apps/order-service/src/utils/seller-ledger-write").__ledgerState;
});

afterAll(async () => {
  if (prisma) await prisma.$disconnect();
});

it("reports a remittance whose ledger row failed, and a retry finishes it", async () => {
  const { shop } = await makeShop();
  const orderId = await makeCashOrder(shop);

  ledgerState.failNext = 1;
  const first = await callRoute(orderId);
  expect(first.status).toBe(502);
  expect(first.next).not.toHaveBeenCalled();
  const afterFirst: any = await prisma.orders.findUnique({
    where: { id: orderId },
    select: { cashRemittedAt: true, cashRemittedBy: true },
  });
  expect(afterFirst.cashRemittedAt).toBeInstanceOf(Date);
  expect(await rowsFor(orderId)).toHaveLength(0);

  const second = await callRoute(orderId);
  expect(second.status).toBe(200);
  expect(second.body).toMatchObject({ success: true, orderId, repaired: true });
  const rows = await rowsFor(orderId);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    entryType: "sale_earning",
    direction: "credit",
    amountMinor: 50000,
    idempotencyKey: `order:${orderId}:earning`,
  });

  const third = await callRoute(orderId);
  expect(third.status).toBe(409);
  expect(await rowsFor(orderId)).toHaveLength(1);
});

it("the repair pass writes the earning for a remittance that has none, once", async () => {
  const { shop } = await makeShop();
  const orderId = await makeCashOrder(shop, { cashRemittedAt: { $date: "2026-12-06T09:00:00Z" } });
  expect(await rowsFor(orderId)).toHaveLength(0);

  await repairSellerLedger();
  const rows = await rowsFor(orderId);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ entryType: "sale_earning", amountMinor: 50000 });

  await repairSellerLedger();
  expect(await rowsFor(orderId)).toHaveLength(1);
});

it("the repair pass reports an earning on a cash order with no remittance, and writes nothing", async () => {
  const { shop } = await makeShop();
  const orderId = await makeCashOrder(shop);
  const now = new Date();
  await insert("ledger_entries", {
    _id: { $oid: hexId() }, orderId: { $oid: orderId }, shopId: { $oid: shop },
    account: "seller", entryType: "sale_earning", direction: "credit", amountMinor: 50000,
    currency: "EGP", idempotencyKey: `order:${orderId}:earning`,
    availableAt: { $date: now.toISOString() },
    createdAt: { $date: now.toISOString() },
  });

  const result = await repairSellerLedger();
  expect(result.unremittedEarnings).toBeGreaterThanOrEqual(1);
  const rows = await rowsFor(orderId);
  expect(rows).toHaveLength(1);
  const order: any = await prisma.orders.findUnique({
    where: { id: orderId },
    select: { cashRemittedAt: true },
  });
  expect(order.cashRemittedAt).toBeNull();
}, 30000);

it("the repair pass writes the reversal for an order that says refunded while the wallet still holds the earning", async () => {
  const { shop } = await makeShop();
  const orderId = await makeCashOrder(shop, { cashRemittedAt: { $date: "2026-12-06T09:00:00Z" } });
  await repairSellerLedger();
  const earned = await rowsFor(orderId);
  expect(earned).toHaveLength(1);

  // The state a run that died between the record write and the sync leaves: the order
  // says refunded, the earning is still there, no reversal.
  await prisma.orders.update({ where: { id: orderId }, data: { refundStatus: "refunded" } });
  expect((await rowsFor(orderId)).filter((r) => r.entryType === "sale_reversal")).toHaveLength(0);

  await repairSellerLedger();
  const reversed = (await rowsFor(orderId)).filter((r) => r.entryType === "sale_reversal");
  expect(reversed).toHaveLength(1);
  expect(reversed[0].amountMinor).toBe(50000);

  await repairSellerLedger();
  expect((await rowsFor(orderId)).filter((r) => r.entryType === "sale_reversal")).toHaveLength(1);
}, 30000);

it("finds a missing row past the size of any single page, and does not re-examine one fixed page", async () => {
  const { shop } = await makeShop();
  const old = await makeCashOrder(shop, { cashRemittedAt: { $date: "2026-11-01T09:00:00Z" } });
  const middle = await makeCashOrder(shop, { cashRemittedAt: { $date: "2026-11-02T09:00:00Z" } });
  const newest = await makeCashOrder(shop, { cashRemittedAt: { $date: "2026-11-03T09:00:00Z" } });
  await repairSellerLedger();
  for (const id of [old, middle]) {
    expect((await rowsFor(id)).length).toBe(1);
  }
  // The newest loses its row: a pass that reads a fixed page of the oldest orders and
  // stops would never come back to it.
  await prisma.ledger_entries.deleteMany({ where: { orderId: newest } });
  expect((await rowsFor(newest)).length).toBe(0);

  await repairSellerLedger();
  expect((await rowsFor(newest)).length).toBe(1);
  expect((await rowsFor(old)).length).toBe(1);
}, 30000);

it("writes the second reversal when a first partial refund is already recorded", async () => {
  const { shop } = await makeShop();
  const orderId = await makeCashOrder(shop, { cashRemittedAt: { $date: "2026-12-06T09:00:00Z" } });
  await repairSellerLedger();
  expect((await rowsFor(orderId))[0].amountMinor).toBe(50000);

  // A first partial refund of 9000, then a second refund taking the rest: the order
  // says refunded with 20000 refunded in total, so the wallet may hold 30000 and not a
  // piaster more. "A reversal exists" is true here and is exactly why the skip was wrong.
  const now = new Date();
  await insert("ledger_entries", {
    _id: { $oid: hexId() }, orderId: { $oid: orderId }, shopId: { $oid: shop },
    account: "seller", entryType: "sale_reversal", direction: "debit", amountMinor: 9000,
    currency: "EGP", idempotencyKey: `order:${orderId}:reversal:1`,
    availableAt: null, createdAt: { $date: now.toISOString() },
  });
  await prisma.orders.update({
    where: { id: orderId },
    data: { refundStatus: "refunded", refundedMinor: 20000 },
  });

  const result = await repairSellerLedger();
  expect(result.reversalRowsWritten).toBeGreaterThanOrEqual(1);
  const reversed = (await rowsFor(orderId))
    .filter((r) => r.entryType === "sale_reversal")
    .reduce((sum, r) => sum + r.amountMinor, 0);
  expect(reversed).toBe(20000);
}, 30000);

it("counts a repair only when a row was written, not when the writer was called", async () => {
  const { shop } = await makeShop();
  const orderId = await makeCashOrder(shop, {
    status: "Pending",
    cashRemittedAt: { $date: "2026-12-06T09:00:00Z" },
  });
  const first = await repairSellerLedger();
  expect(first.earningRowsWritten).toBe(0);
  expect((await rowsFor(orderId)).length).toBe(0);
}, 30000);

it("answers the remittance of an order that cannot earn yet without calling it a failure", async () => {
  const { shop } = await makeShop();
  const orderId = await makeCashOrder(shop, { status: "Pending" });
  const first = await callRoute(orderId);
  expect(first.status).toBe(200);
  expect(first.body).toMatchObject({ success: true, orderId });
  expect(first.body.earningDue).toBeTruthy();
  expect((await rowsFor(orderId)).length).toBe(0);

  await prisma.orders.update({ where: { id: orderId }, data: { status: "Paid" } });
  const second = await callRoute(orderId);
  expect(second.status).toBe(200);
  expect((await rowsFor(orderId)).length).toBe(1);
}, 30000);

it("does not debit a refund that is still pending at the provider", async () => {
  const { shop } = await makeShop();
  const orderId = await makeCashOrder(shop, { cashRemittedAt: { $date: "2026-12-06T09:00:00Z" } });
  await repairSellerLedger();
  expect((await rowsFor(orderId))[0].amountMinor).toBe(50000);

  // refundedMinor counts a refund the moment the provider creates it, so a pending
  // refund is money on its way and not money the buyer has back. The order's status
  // stays "pending" until every contributing refund settles.
  await prisma.orders.update({
    where: { id: orderId },
    data: { refundStatus: "pending", refundedMinor: 10000 },
  });
  await repairSellerLedger();
  const reversals = (await rowsFor(orderId)).filter((r) => r.entryType === "sale_reversal");
  expect(reversals).toHaveLength(0);
}, 30000);

it("does not debit a refund that failed", async () => {
  const { shop } = await makeShop();
  const orderId = await makeCashOrder(shop, { cashRemittedAt: { $date: "2026-12-06T09:00:00Z" } });
  await repairSellerLedger();

  // A failed refund never moves money back, and nothing lowers refundedMinor for it
  // because there is no charge.refund.updated handler. The status never says
  // "refunded", and that is the only settled evidence the order record carries.
  await prisma.orders.update({
    where: { id: orderId },
    data: { refundStatus: null, refundedMinor: 10000 },
  });
  await repairSellerLedger();
  const reversals = (await rowsFor(orderId)).filter((r) => r.entryType === "sale_reversal");
  expect(reversals).toHaveLength(0);
}, 30000);

it("does not debit the reservation a manual cash refund writes before anybody is paid", async () => {
  const { shop } = await makeShop();
  const orderId = await makeCashOrder(shop, {
    total: 450,
    cashRemittedAt: { $date: "2026-12-06T09:00:00Z" },
  });
  await repairSellerLedger();
  expect((await rowsFor(orderId))[0].amountMinor).toBe(45000);

  // What a manual cash-refund decision leaves: a reservation on the order and no money
  // moved yet. refundedMinor is 50000 here only because the reservation is written with
  // moneyMoved: false; the buyer has nothing back.
  await prisma.orders.update({
    where: { id: orderId },
    data: { refundStatus: "manual_pending", refundedMinor: 50000 },
  });
  await repairSellerLedger();
  const reversals = (await rowsFor(orderId)).filter((r) => r.entryType === "sale_reversal");
  expect(reversals).toHaveLength(0);
  const order: any = await prisma.orders.findUnique({
    where: { id: orderId },
    select: { refundStatus: true, refundedMinor: true },
  });
  expect(order.refundStatus).toBe("manual_pending");
  expect(order.refundedMinor).toBe(50000);
}, 30000);
