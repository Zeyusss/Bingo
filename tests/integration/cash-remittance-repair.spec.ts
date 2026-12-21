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
const { assertTestDatabase } = require("../support/test-database");
const url = process.env.MONGO_TEST_URL ?? "";
process.env.STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY ?? "sk_test_probe";

jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => {
  const actual = jest.requireActual("../../apps/order-service/src/utils/seller-ledger-write");
  const state: {
    failNext: number;
    pretendEmpty: number;
    pretendFor: string;
    pretendEmptyAll: boolean;
    calls: string[];
    prisma: any;
  } = {
    failNext: 0,
    pretendEmpty: 0,
    pretendFor: "",
    pretendEmptyAll: false,
    calls: [],
    prisma: null,
  };
  return {
    ...actual,
    __ledgerState: state,
    // The second argument travels through. The pass hands the writer
    // `{ refundSettled: true }` for every row it selected, and a wrapper that dropped
    // the options made the writer refuse every reversal the pass asked for - so the
    // reservation cases below passed with the selection clause removed. The harness,
    // not the code, was answering "no debit".
    syncSellerLedgerForOrder: jest.fn(async (orderId: string, options?: Record<string, unknown>) => {
      state.calls.push(orderId);
      // Every call answers "nothing written", without writing: the input that tells a counter of
      // rows from a counter of calls. Nothing is created, so nothing can be counted as a repair.
      if (state.pretendEmptyAll) return { written: [], skipped: "", dropped: null };
      if (state.failNext > 0) {
        state.failNext -= 1;
        throw new Error("the ledger write failed");
      }
      if (state.pretendEmpty > 0 && orderId === state.pretendFor) {
        state.pretendEmpty -= 1;
        // A concurrent writer lands the row between this run's read and its call, and this
        // call writes nothing. The totals move while `written` stays empty: that is the
        // input that tells counting from the returned keys apart from comparing two reads.
        const order = await state.prisma.orders.findUnique({
          where: { id: orderId },
          select: { shopId: true },
        });
        await state.prisma.ledger_entries.create({
          data: {
            orderId,
            shopId: order.shopId,
            account: "seller",
            entryType: "sale_reversal",
            direction: "debit",
            amountMinor: 50000,
            currency: "EGP",
            idempotencyKey: `order:${orderId}:reversal:concurrent`,
            availableAt: null,
          },
        });
        return { written: [], skipped: "", dropped: null };
      }
      return actual.syncSellerLedgerForOrder(orderId, options);
    }),
  };
});

let prisma: any;
let recordCashRemittance: any;
let repairSellerLedger: any;
let ledgerState: {
  failNext: number;
  pretendEmpty: number;
  pretendFor: string;
  pretendEmptyAll: boolean;
  calls: string[];
  prisma: any;
};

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

// Two hours: longer than the pass's settle skip, so a case that wants an order the sweep
// will look at does not have to know the interval. A case that tests the skip overrides
// `updatedAt` itself.
const settled = (ms = 2 * 60 * 60 * 1000) => new Date(Date.now() - ms).toISOString();

const makeCashOrder = async (shopId: string, extra: Record<string, unknown> = {}) => {
  const orderId = hexId();
  const now = new Date();
  await insert("orders", {
    _id: { $oid: orderId }, stateVersion: 0, shopId: { $oid: shopId }, userId: { $oid: hexId() }, products: [],
    total: 500, status: "Paid", paymentMethod: "Cash on Delivery", platformFeeMinor: 5000,
    deliveryStatus: "Delivered", isDeleted: false,
    deliveredAt: { $date: "2026-11-25T10:00:00Z" },
    createdAt: { $date: now.toISOString() }, updatedAt: { $date: settled() },
    ...extra,
  });
  return orderId;
};

/** A delivered card order, which is the population the card arm exists for. */
const makeCardOrder = async (shopId: string, extra: Record<string, unknown> = {}) => {
  const orderId = hexId();
  const now = new Date();
  await insert("orders", {
    _id: { $oid: orderId }, stateVersion: 0, shopId: { $oid: shopId }, userId: { $oid: hexId() }, products: [],
    total: 500, status: "Paid", paymentMethod: "Card", platformFeeMinor: 5000,
    fundsHeldBy: "platform", deliveryStatus: "Delivered", isDeleted: false,
    deliveredAt: { $date: settled(5 * 24 * 60 * 60 * 1000) },
    createdAt: { $date: now.toISOString() }, updatedAt: { $date: settled() },
    ...extra,
  });
  return orderId;
};

/** Set a field the way a live writer would, without Prisma's @updatedAt rewriting it. */
const rawUpdate = async (orderId: string, set: Record<string, unknown>) => {
  const res: any = await prisma.$runCommandRaw({
    update: "orders",
    updates: [{ q: { _id: { $oid: orderId } }, u: { $set: set } }],
  });
  if (res.nModified !== 1 && res.n !== 1) throw new Error(`update failed: ${JSON.stringify(res)}`);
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
  assertTestDatabase(process.env.MONGO_TEST_URL ?? process.env.DATABASE_URL, "tests/integration/cash-remittance-repair.spec.ts");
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

  await repairSellerLedger();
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
  // A distinct session per order: the schema carries @@unique([sessionId, shopId]), so three
  // orders on one shop with no session would collide on the second insert and this case
  // could only ever set up on a database pushed without the index.
  const old = await makeCashOrder(shop, { sessionId: "page-old", cashRemittedAt: { $date: "2026-11-01T09:00:00Z" } });
  const middle = await makeCashOrder(shop, { sessionId: "page-middle", cashRemittedAt: { $date: "2026-11-02T09:00:00Z" } });
  const newest = await makeCashOrder(shop, { sessionId: "page-newest", cashRemittedAt: { $date: "2026-11-03T09:00:00Z" } });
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

  await repairSellerLedger();
  // The two rows by amount. What the pass writes is decided by `reversalEntryFor`
  // (packages/utils/seller-ledger.ts:306-344): the amount is the recorded net less the order's
  // own earning, and the caller hands it the net of the credits and the reversals already
  // written (seller-ledger-write.ts:499). Here that is (50000 credited - 9000 already reversed)
  // - 30000 still owed = 11000.
  //
  // The total this replaced was a real witness, not a vacuous one: `writePlanned`
  // (seller-ledger-write.ts:112-137) is a create and nothing else - a duplicate key answers
  // "already" and no path updates an existing row - so the seeded 9000 cannot be changed by the
  // pass, and the loop writes at most one row per call. A wrong 20000 would have totalled 29000,
  // writing nothing 9000, 5000 would have totalled 14000, and every one of those reddened the
  // sum. What naming the rows adds is the count and the split: a zero-amount row, or a second
  // and third row that still sum to 20000, now fail.
  const reversals = (await rowsFor(orderId)).filter((r) => r.entryType === "sale_reversal");
  expect(reversals.map((r) => r.amountMinor).sort((a, b) => a - b)).toEqual([9000, 11000]);
}, 30000);

it("counts a repair only when a row was written, not when the writer was called", async () => {
  const { shop } = await makeShop();
  // A remitted cash order whose earning row is missing is what the pass's first arm selects
  // (`sellerLedgerCashEarningWhere`, seller-ledger-repair.job.ts:161-176), so the writer is called
  // for this order and, under the switch below, answers "nothing written". An order without a
  // remittance is the mirror population: the pass counts it and never calls the writer, so a case
  // built on one proves nothing about the counter.
  const orderId = await makeCashOrder(shop, { cashRemittedAt: { $date: "2026-12-06T09:00:00Z" } });
  // Every writer call answers "nothing written" and creates nothing, so no call in this run can
  // be a repair. The counter is read from the keys each call returned
  // (seller-ledger-repair.job.ts:183) rather than from a difference between two reads, and the
  // pass announces its summary only when one of those counters is non-zero (:505-512) - so a
  // counter that counted calls would have the pass announcing repairs it did not make.
  //
  // Asserted as a whole-run property rather than as a zero across the database: the earlier form
  // read `earningRowsWritten` toBe(0) with the real writer in place, which another spec's order
  // could break in a shared database. Here every call is answered empty, so zero is the only
  // answer a row-counter can give whatever else is in the database, and this order being among
  // the calls proves the arm ran rather than skipped.
  ledgerState.pretendEmptyAll = true;
  ledgerState.calls.length = 0;
  const first = await repairSellerLedger();
  ledgerState.pretendEmptyAll = false;

  expect(ledgerState.calls).toContain(orderId);
  expect(first.earningRowsWritten).toBe(0);
  expect((await rowsFor(orderId)).length).toBe(0);
}, 30000);

it("counts a reversal only when this run wrote it, not when the writer was called", async () => {
  const { shop } = await makeShop();
  const orderId = await makeCashOrder(shop, { cashRemittedAt: { $date: "2026-12-06T09:00:00Z" } });
  const now = new Date();
  await insert("ledger_entries", {
    _id: { $oid: hexId() }, orderId: { $oid: orderId }, shopId: { $oid: shop },
    account: "seller", entryType: "sale_earning", direction: "credit", amountMinor: 50000,
    currency: "EGP", idempotencyKey: `order:${orderId}:earning`,
    availableAt: { $date: now.toISOString() },
    createdAt: { $date: now.toISOString() },
  });
  // Refunded with a figure above zero and no reversal row, so the arm has something to ask for
  // and the writer is called. The reconciled-row case below cannot stand in for this: it reaches
  // the order and returns before the call, because the wallet already holds the reversal it
  // would ask for, so a call-counting counter would read zero there and the assertion would be
  // green for the wrong reason.
  await prisma.orders.update({
    where: { id: orderId },
    data: { refundStatus: "refunded", refundedMinor: 10000 },
  });

  ledgerState.pretendEmptyAll = true;
  ledgerState.calls.length = 0;
  const first = await repairSellerLedger();
  ledgerState.pretendEmptyAll = false;

  expect(ledgerState.calls).toContain(orderId);
  expect(first.reversalRowsWritten).toBe(0);
  expect((await rowsFor(orderId)).filter((r) => r.entryType === "sale_reversal")).toHaveLength(0);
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

it("does not debit the reservation a refund the provider refused leaves", async () => {
  const { shop } = await makeShop();
  const orderId = await makeCashOrder(shop, { cashRemittedAt: { $date: "2026-12-06T09:00:00Z" } });
  await repairSellerLedger();
  expect((await rowsFor(orderId))[0].amountMinor).toBe(50000);

  // A refund the provider refused leaves the money where it was, and what it leaves
  // behind is a reservation plus the status that asks for a person: "manual", with the
  // reason in refundNote. The status never says "refunded", and that is the only
  // settled evidence the order record carries.
  //
  // The state this case used to build - refundStatus null with refundedMinor above the
  // reversal total - is byte for byte the state a settled partial card refund leaves,
  // because the webhook writes the amount and leaves the status where it was. That is
  // the state this arm exists to repair, so a fixture cannot be both and this one is
  // the failure the code actually writes.
  const { recordRefundedMinor } = require("../../apps/order-service/src/utils/order-refund-record");
  await recordRefundedMinor({
    tx: prisma,
    orderId,
    amountMinor: 10000,
    orderTotalMinor: 50000,
    moneyMoved: false,
  });
  await prisma.orders.update({
    where: { id: orderId },
    data: { refundStatus: "manual", refundNote: "the provider refused the refund" },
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

it("writes the earning for a delivered card order that never earned one", async () => {
  // The hole the cash arm cannot see: a card order earns on the delivery transition, so a
  // sync that threw there leaves no row and no later transition to come back for it.
  const { shop } = await makeShop();
  const orderId = await makeCardOrder(shop);
  expect(await rowsFor(orderId)).toHaveLength(0);

  await repairSellerLedger();
  const rows = await rowsFor(orderId);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    entryType: "sale_earning",
    direction: "credit",
    amountMinor: 45000,
    idempotencyKey: `order:${orderId}:earning`,
  });

  await repairSellerLedger();
  expect(await rowsFor(orderId)).toHaveLength(1);
}, 30000);

it("does not re-derive a card delivery older than the 30-day window", async () => {
  const { shop } = await makeShop();
  const orderId = await makeCardOrder(shop, {
    deliveredAt: { $date: settled(40 * 24 * 60 * 60 * 1000) },
  });
  await repairSellerLedger();
  // Asserted on this order's own rows rather than on the global counter: `earningRowsWritten`
  // is a total over the collection and the integration config runs files in parallel workers
  // against one database, so a 0 there could come from another worker or from this arm being
  // dead. This order having no row is the fact the case is about.
  expect(await rowsFor(orderId)).toHaveLength(0);
}, 30000);

it("skips an order that moved inside the interval, and repairs it once it has settled", async () => {
  // The guard is a skip, not a cap: the same order is repaired on a later run. It exists
  // so the sweep cannot arrive between a live writer's record write and its sync.
  const { shop } = await makeShop();
  const orderId = await makeCardOrder(shop, { updatedAt: { $date: settled(60 * 1000) } });
  await repairSellerLedger();
  expect(await rowsFor(orderId)).toHaveLength(0);

  await rawUpdate(orderId, { updatedAt: { $date: settled() } });
  await repairSellerLedger();
  expect(await rowsFor(orderId)).toHaveLength(1);
}, 30000);

it("applies the same skip to the cash arm", async () => {
  const { shop } = await makeShop();
  const orderId = await makeCashOrder(shop, {
    cashRemittedAt: { $date: "2026-12-06T09:00:00Z" },
    updatedAt: { $date: settled(60 * 1000) },
  });
  await repairSellerLedger();
  expect(await rowsFor(orderId)).toHaveLength(0);

  await rawUpdate(orderId, { updatedAt: { $date: settled() } });
  await repairSellerLedger();
  expect(await rowsFor(orderId)).toHaveLength(1);
}, 30000);

it("keeps repairing a remitted cash order of any age", async () => {
  // The cash arm has no outer bound: the remittance is the evidence, and nothing else
  // will ever write that row. A window here would stop repairing an old hole.
  const { shop } = await makeShop();
  const orderId = await makeCashOrder(shop, { cashRemittedAt: { $date: "2026-09-01T09:00:00Z" } });
  await repairSellerLedger();
  expect(await rowsFor(orderId)).toHaveLength(1);
}, 30000);

it("earns nothing for cash the platform has no record of receiving, and earns it when the remittance lands", async () => {
  // The cash delivery gate, driven through the writer itself: a delivered COD order earns
  // only once the money is in. The sweep cannot reach one of these at all - its cash arm
  // selects on the remittance - so a case that only swept would pass with the gate removed.
  const { shop } = await makeShop();
  const orderId = await makeCashOrder(shop);
  const writer = require("../../apps/order-service/src/utils/seller-ledger-write").syncSellerLedgerForOrder;
  const refused = await writer(orderId);
  expect(refused.written).toEqual([]);
  expect(await rowsFor(orderId)).toHaveLength(0);
  await repairSellerLedger();
  expect(await rowsFor(orderId)).toHaveLength(0);
  const before: any = await prisma.orders.findUnique({
    where: { id: orderId },
    select: { cashRemittedAt: true },
  });
  expect(before.cashRemittedAt).toBeNull();

  const remitted = await callRoute(orderId);
  expect(remitted.status).toBe(200);
  const rows = await rowsFor(orderId);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ entryType: "sale_earning", amountMinor: 50000 });

  await repairSellerLedger();
  expect(await rowsFor(orderId)).toHaveLength(1);
}, 30000);

it("writes the reversal for a refunded order even when another writer's row lands during the call", async () => {
  const { shop } = await makeShop();
  const orderId = await makeCashOrder(shop, { cashRemittedAt: { $date: "2026-12-06T09:00:00Z" } });
  await repairSellerLedger();
  expect((await rowsFor(orderId))[0].amountMinor).toBe(50000);
  await prisma.orders.update({ where: { id: orderId }, data: { refundStatus: "refunded" } });

  // The writer is stubbed to answer `written: []` while a concurrent writer's row lands, so
  // the reversed total rises across this run without this run writing anything. Counting
  // from the returned keys reports 0; comparing the two reads reported 1, which is how two
  // sweeps racing each claimed the other's repair.
  ledgerState.prisma = prisma;
  ledgerState.pretendFor = orderId;
  ledgerState.pretendEmpty = 1;
  await repairSellerLedger();

  expect((await rowsFor(orderId)).filter((r) => r.entryType === "sale_reversal")).toHaveLength(1);
  // The row above is the claim. The pass's own `reversalRowsWritten` used to be asserted zero
  // here, and it cannot carry that claim: it is a total over every order the pass walks, so
  // another spec's order can move it and this test would go red for work it did not do. The
  // comment that used to sit here also pointed at two other counter assertions by line number;
  // those are gone, so the reference is removed rather than left pointing at nothing.
  // Clearing `ledger_entries` in the fixture does not fix it - it manufactures work for the
  // pass instead, because every earlier order then has no row to read.
}, 30000);
it("leaves a movement another writer already wrote alone, and repairs it when it is missing", async () => {
  const { shop } = await makeShop();
  const orderId = await makeCashOrder(shop, { cashRemittedAt: { $date: "2026-12-06T09:00:00Z" } });
  await repairSellerLedger();
  expect((await rowsFor(orderId))[0].amountMinor).toBe(50000);

  const now = new Date();
  await insert("ledger_entries", {
    _id: { $oid: hexId() }, orderId: { $oid: orderId }, shopId: { $oid: shop },
    account: "seller", entryType: "sale_reversal", direction: "debit", amountMinor: 50000,
    currency: "EGP", idempotencyKey: `order:${orderId}:reversal:reconciled`,
    availableAt: null, createdAt: { $date: now.toISOString() },
  });
  // The order says a partial refund of 10000 while the wallet already holds a 50000
  // reversal, which is the shape two writers on one movement leaves. No index ties
  // `:reversal:reconciled` to `:reversal:<n>`, so the amount check is the only thing that
  // can stop a second debit here.
  await prisma.orders.update({ where: { id: orderId }, data: { refundedMinor: 10000 } });

  await repairSellerLedger();
  const afterFirst = (await rowsFor(orderId)).filter((r) => r.entryType === "sale_reversal");
  expect(afterFirst).toHaveLength(1);
  expect(afterFirst[0].idempotencyKey).toBe(`order:${orderId}:reversal:reconciled`);

  // And a movement that is genuinely missing is repaired, under this pass's own key: the
  // guard must not turn into a wall that leaves a lost debit lost.
  await prisma.ledger_entries.deleteMany({
    where: { orderId, idempotencyKey: `order:${orderId}:reversal:reconciled` },
  });
  await repairSellerLedger();
  const repaired = (await rowsFor(orderId)).filter((r) => r.entryType === "sale_reversal");
  expect(repaired).toHaveLength(1);
  expect(repaired[0].idempotencyKey).toBe(`order:${orderId}:reversal:1`);
}, 30000);

it("reverses the refunded share of a card order whose earning row was missing, because the card arm runs before the reversal arm", async () => {
  // The one shape where the order of the two arms decides the money. The order was delivered
  // with a partial refund recorded on it and no `refundStatus` written - the shape a partial
  // refund leaves - and its earning row was never written, so the card arm has to credit it.
  // The card arm reads the order as it stands, where a refund that is not marked settled is a
  // reservation and the order is still worth its full 45000. The reversal arm runs after it and
  // asks what the seller may keep, which is 27000 once the 20000 refund is counted. So the two
  // rows are a 45000 credit and an 18000 debit, and the wallet nets to the kept share.
  //
  // Swap the arms and the reversal arm runs first, reads an empty ledger, computes what is owed
  // as 0 - 0 - 27000 and declines for want of anything to take back; the credit then lands on
  // its own and the seller keeps the 18000 the buyer was given. That is the failure this case
  // exists to catch, and it is invisible unless both arms run in one pass over one order.
  const { shop } = await makeShop();
  const orderId = await makeCardOrder(shop, { refundedMinor: 20000 });
  expect(await rowsFor(orderId)).toHaveLength(0);

  await repairSellerLedger();

  const rows = await rowsFor(orderId);
  const credits = rows.filter((row) => row.entryType === "sale_earning");
  const debits = rows.filter((row) => row.entryType === "sale_reversal");
  expect(credits).toHaveLength(1);
  expect(credits[0].amountMinor).toBe(45000);
  expect(debits).toHaveLength(1);
  expect(debits[0].amountMinor).toBe(18000);
  expect(credits[0].amountMinor - debits[0].amountMinor).toBe(27000);
}, 30000);

it("leaves a card order in a refund reservation alone, and credits one already refunded with only the share the seller keeps", async () => {
  // The card arm selects delivered card orders, and a refund that is committed but not settled
  // is not a reason to skip one - except for the three states the reversal arm calls a
  // reservation. Crediting one of those would put the platform's soon-to-be-refunded share in
  // the seller's withdrawable balance, and the reversal arm would later find nothing owed
  // because the order reads refunded by then. The exclusion is the only thing standing between
  // the seller and that share, and the three values come from one constant both arms share, so
  // this case drives all three rather than the two that happened to be named.
  const { shop } = await makeShop();
  const pending = await makeCardOrder(shop, { refundStatus: "pending", refundedMinor: 20000 });
  const manualPending = await makeCardOrder(shop, { refundStatus: "manual_pending", refundedMinor: 20000 });
  const manual = await makeCardOrder(shop, { refundStatus: "manual", refundedMinor: 20000 });
  const refunded = await makeCardOrder(shop, { refundStatus: "refunded", refundedMinor: 20000 });

  await repairSellerLedger();

  for (const [label, orderId] of [
    ["pending", pending],
    ["manual_pending", manualPending],
    ["manual", manual],
  ] as const) {
    expect({ label, rows: await rowsFor(orderId) }).toEqual({ label, rows: [] });
  }

  // The refunded one is not a reservation: the writer reads the order as already net of the
  // refund, so the credit is the kept share (45000 less the fee share of the 20000 that went
  // back) and there is nothing left for the reversal arm to take.
  const rows = await rowsFor(refunded);
  const credits = rows.filter((row) => row.entryType === "sale_earning");
  expect(credits).toHaveLength(1);
  expect(credits[0].amountMinor).toBe(27000);
  expect(rows.filter((row) => row.entryType === "sale_reversal")).toHaveLength(0);
}, 30000);
