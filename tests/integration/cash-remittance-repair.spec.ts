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
