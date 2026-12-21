/**
 * The settle path's caught duplicate, against a real replica set.
 *
 * `writePlanned` (seller-ledger-write.ts:119-155) catches the ledger's duplicate-key error and
 * answers "already". The client catches it; the server does not. Inside a MongoDB transaction a
 * duplicate-key insert aborts the transaction server-side, so the caller's NEXT statement on that
 * session fails with "Transaction ... has been aborted" (P2028 / code 251). `settleManualRefund`
 * (case-decision.ts:558) runs the seller's reversal inside its own `prisma.$transaction`, and
 * writes `case_events` on that same `tx` after the writer returns.
 *
 * The question this file answers: can the product's own path produce a caught duplicate inside
 * that transaction, with no double that aborts on purpose? The second case makes one by writing a
 * reversal row under the key the loop is about to use, holding less money than is owed - so the
 * insert collides, the loop re-reads, still owes, and collides again. What happens to the
 * `case_events` write after that is the answer.
 *
 * The first case is the same fixture with no colliding row: it settles, so a red in the second is
 * about the duplicate and not about a fixture that never reached the path.
 */
jest.mock("@packages/libs/redis", () => {
  const store = new Map<string, string>();
  return {
    __esModule: true,
    default: {
      get: async (key: string) => store.get(key) ?? null,
      set: async (key: string, value: string, ...rest: unknown[]) => {
        if (rest.includes("NX") && store.has(key)) return null;
        store.set(key, value);
        return "OK";
      },
      eval: async (script: string, _count: number, key: string, token: string) => {
        if (store.get(key) !== token) return 0;
        if (String(script).includes("del")) store.delete(key);
        return 1;
      },
      del: async (key: string) => (store.delete(key) ? 1 : 0),
      // The reversal retry reads a counter's remaining life with ttl. Without it the mock takes the
      // older cases in this file out at setup - "Property `ttl` does not exist in the provided
      // object" at the jest.spyOn(redis, "ttl") line - because a file-level mock replaces the
      // module for every case, not only for the ones that drove the decision route.
      ttl: async (key: string) => (store.has(key) ? 59 : -2),
    },
  };
});

// The cleanup this file does - the order lines the two-decision describe writes - removes rows, so
// the suite has to say which database it is pointed at before it clears anything. The guard in
// scripts/check-test-database-guard.js refuses a suite that removes rows without this call.
const { assertTestDatabase } = require("../support/test-database");

jest.mock("../../apps/order-service/src/utils/processRefund", () => ({
  processRefund: jest.fn(async () => ({ refunded: true, pending: false, message: "ok" })),
  refundAlreadyIssued: jest.fn(async () => true),
  refundStateAtProvider: jest.fn(async () => ({ state: "succeeded", refundIds: [] })),
}));

const url = process.env.MONGO_TEST_URL ?? "";

// The admin who drives the dispute route below. A notification written on that path
// carries the caller's id as `creatorId`, which is an ObjectId: a string like "admin-1"
// is refused by the driver and logged as "Malformed ObjectID ... got: 'admin-1'" rather
// than failing a case, so the noise hid in a suite where a real malformed id would look
// the same. One constant rather than four copies of a hex string.
const ADMIN_ID = "64b000000000000000000001";

let prisma: any;
let syncSellerLedgerForOrder: (
  orderId: string,
  options?: { refundEventId?: string; refundSettled?: boolean },
) => Promise<{
  written: string[];
  skipped: string;
  dropped?: string | null;
  refusals?: Array<{ orderId: string; movementKey: string; reason: string }>;
}>;
let readShopLedger: (shopId: string, options?: { limit?: number }) => Promise<any[]>;
let heldMinorForShop: (shopId: string) => Promise<number>;
let paidDirectlyToSellerMinor: (shopId: string) => Promise<number>;
let unattributedMinorForShop: (
  shopId: string,
) => Promise<{ minor: number; count: number; orderIds: string[] }>;
let discountMinorForShop: (shopId: string) => Promise<number>;
let getSellerWallet: (req: any, res: any, next: any) => Promise<any>;
let walletBalanceOf: any;
let commitWithdrawalRequest: (
  data: Record<string, unknown>,
  idempotencyKey: string,
  options: { shopId: string; capMinor: number },
  client?: any,
  hooks?: { afterPendingRead?: () => Promise<void> },
) => Promise<{
  ok: boolean;
  reason?: string;
  row?: any;
  replay?: boolean;
  pendingMinor?: number;
  attempts: number;
}>;

const hexId = () =>
  Array.from({ length: 24 }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");

const insert = async (collection: string, document: Record<string, unknown>) => {
  const res: any = await prisma.$runCommandRaw({ insert: collection, documents: [document] });
  if (res.n !== 1) throw new Error(`insert into ${collection} failed: ${JSON.stringify(res)}`);
};

let shopId: string;

/** A shop with a seller, so the writer can read the seller's release delay. */
const makeShop = async (releaseDelayDays?: number) => {
  const seller = hexId();
  const shop = hexId();
  const now = new Date();
  await insert("sellers", {
    _id: { $oid: seller },
    name: "Wallet Spec Seller",
    email: `wallet-${seller}@example.test`,
    phone_number: `+2001${seller.slice(0, 8)}`,
    country: "EG",
    password: "x",
    ...(releaseDelayDays === undefined ? {} : { releaseDelayDays }),
    createdAt: { $date: now.toISOString() },
    updatedAt: { $date: now.toISOString() },
  });
  await insert("shops", {
    _id: { $oid: shop },
    name: `Wallet Spec Shop ${shop.slice(0, 6)}`,
    slug: `wallet-spec-${shop}`,
    category: [],
    address: "Cairo",
    socialLinks: [],
    sellerId: { $oid: seller },
    createdAt: { $date: now.toISOString() },
    updatedAt: { $date: now.toISOString() },
  });
  return { sellerId: seller, shopId: shop };
};

/**
 * The provider's dispute row for an order: the record that says the chargeback was won.
 *
 * A chargeback credit is not written on a guess. A per-order debit is claimed by a win only
 * when the order's disputes say so, and an order with no dispute row is not credited at all -
 * the repair pass counts it and leaves it for a person (seller-ledger-repair.job.ts). So a case
 * about the credit has to record the win first, or it is a case about the guard.
 */
const makeDispute = async (orderId: string, state: string, disputeId = "dp_1") => {
  const now = new Date();
  await insert("chargeback_disputes", {
    _id: { $oid: hexId() },
    orderId: { $oid: orderId },
    disputeId,
    paymentIntentId: `pi_${orderId}`,
    state,
    openedAt: { $date: new Date(now.getTime() - 3600_000).toISOString() },
    ...(state === "open" ? {} : { decidedAt: { $date: now.toISOString() } }),
    updatedAt: { $date: now.toISOString() },
  });
};

type OrderFixture = {
  id?: string;
  status?: string;
  paymentMethod?: string;
  total?: number;
  platformFeeMinor?: number;
  fundsHeldBy?: string | null;
  deliveryStatus?: string;
  deliveredAt?: string | null;
  deliveryConfirmedAt?: string | null;
  cashRemittedAt?: string | null;
  refundedMinor?: number | null;
  refundStatus?: string | null;
  isDeleted?: boolean;
  shopId?: string;
};

const makeOrder = async (fixture: OrderFixture = {}) => {
  const id = fixture.id ?? hexId();
  const now = new Date();
  const document: Record<string, unknown> = {
    _id: { $oid: id },
    // The position a fixture order starts at: `orders.stateVersion` is a required `Int @default(0)`,
    // and a default is not a write, so a raw insert that leaves it out writes a row no claim can pin.
    stateVersion: 0,
    shopId: { $oid: fixture.shopId ?? shopId },
    userId: { $oid: hexId() },
    products: [],
    total: fixture.total ?? 500,
    status: fixture.status ?? "Paid",
    paymentMethod: fixture.paymentMethod ?? "Card",
    platformFeeMinor: fixture.platformFeeMinor ?? 5000,
    deliveryStatus: fixture.deliveryStatus ?? "Delivered",
    isDeleted: fixture.isDeleted ?? false,
    createdAt: { $date: now.toISOString() },
    updatedAt: { $date: now.toISOString() },
  };
  if (fixture.fundsHeldBy === null) {
    // Absent, the way every order paid before the switch reads.
  } else {
    document.fundsHeldBy = fixture.fundsHeldBy ?? "platform";
  }
  if (fixture.deliveredAt !== null) {
    document.deliveredAt = { $date: fixture.deliveredAt ?? "2026-11-25T10:00:00Z" };
  }
  if (fixture.deliveryConfirmedAt) {
    document.deliveryConfirmedAt = { $date: fixture.deliveryConfirmedAt };
  }
  if (fixture.cashRemittedAt) {
    document.cashRemittedAt = { $date: fixture.cashRemittedAt };
  }
  if (fixture.refundedMinor !== null && fixture.refundedMinor !== undefined) {
    document.refundedMinor = fixture.refundedMinor;
  }
  if (fixture.refundStatus) {
    document.refundStatus = fixture.refundStatus;
  }
  await insert("orders", document);
  return id;
};

const rowsFor = async (orderId: string) =>
  (await prisma.ledger_entries.findMany({
    where: { orderId },
    select: {
      entryType: true,
      direction: true,
      amountMinor: true,
      availableAt: true,
      idempotencyKey: true,
      shopId: true,
    },
    orderBy: { idempotencyKey: "asc" },
  })) as any[];

/**
 * The shop's wallet as the seller reads it, at one fixed moment: the ledger summed,
 * with what a case holds taken off. The moment matters - a release that has not
 * happened yet is not available - so it is named here rather than left to now().
 */
const walletFor = async (shop: string) =>
  walletBalanceOf(await readShopLedger(shop), {
    now: new Date("2026-12-08T12:00:00Z"),
    heldMinor: await heldMinorForShop(shop),
    pendingRequestMinor: 0, refundReservedMinor: 0 /* stated zero: this fixture has no reserved refund */ });

const setOrder = async (orderId: string, data: Record<string, unknown>) => {
  await prisma.orders.update({ where: { id: orderId }, data });
};

beforeAll(async () => {
  assertTestDatabase(url, "tests/integration/seller-wallet-ledger.spec.ts");
  if (!/replicaSet|mongodb\+srv/.test(url)) {
    throw new Error(
      "test:integration needs MONGO_TEST_URL pointing at a replica set, for example " +
        "'mongodb://localhost:27017/bingo_test?replicaSet=rs0&directConnection=true'.",
    );
  }

  process.env.DATABASE_URL = url;
  process.env.STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY ?? "sk_test_wallet_spec";
  process.env.KAFKA_ENABLED = "false";

  prisma = require("@packages/libs/prisma").default;

  // The wallet's idempotency is the database's unique index, not a check in the
  // code, so the index has to exist here exactly as `prisma db push` creates it
  // in a deployed database. Without this the duplicate cases below pass for the
  // wrong reason on a database nobody pushed.
  await prisma.$runCommandRaw({
    createIndexes: "ledger_entries",
    indexes: [{ key: { idempotencyKey: 1 }, name: "idempotencyKey_1", unique: true }],
  });
  // A refusal is recorded once per order, movement and reason, and that is also an
  // index rather than a check: the sync runs on every transition and on a schedule,
  // and two runs can reach the same uncomputable movement at once.
  // One hold row per shop: the document two commits collide on, so a second row would
  // make the serialization point ambiguous.
  await prisma.$runCommandRaw({
    createIndexes: "withdrawal_holds",
    indexes: [{ key: { shopId: 1 }, name: "shopId_1", unique: true }],
  });
  await prisma.$runCommandRaw({
    createIndexes: "ledger_refusals",
    indexes: [
      {
        key: { orderId: 1, movementKey: 1, reason: 1 },
        name: "orderId_movementKey_reason",
        unique: true,
      },
    ],
  });
  const writer = require("../../apps/order-service/src/utils/seller-ledger-write");
  syncSellerLedgerForOrder = writer.syncSellerLedgerForOrder;
  readShopLedger = writer.readShopLedger;
  heldMinorForShop = writer.heldMinorForShop;
  paidDirectlyToSellerMinor = writer.paidDirectlyToSellerMinor;
  unattributedMinorForShop = writer.unattributedMinorForShop;
  discountMinorForShop = writer.discountMinorForShop;
  getSellerWallet = require("../../apps/order-service/src/controllers/order/wallet").getSellerWallet;
  walletBalanceOf = require("../../packages/utils/seller-ledger").walletBalanceOf;
  commitWithdrawalRequest = require("../../apps/order-service/src/utils/withdrawal-commit").commitWithdrawalRequest;

  ({ shopId } = await makeShop());
});

afterAll(async () => {
  if (prisma) await prisma.$disconnect();
});


// The fixture is the ledger suite's own, taken whole so the settle path here is reached the way
// that suite reaches it. Not every helper it carries is used by the two cases below, and they are
// named here rather than deleted so the fixture stays a copy of the one that is known to work.

describe("a caught duplicate inside the settle's transaction", () => {
  // Named so the copied fixture keeps its helpers; the two cases below use the ones they need.
  beforeAll(() => {
    void [ADMIN_ID, paidDirectlyToSellerMinor, unattributedMinorForShop, discountMinorForShop, getSellerWallet, commitWithdrawalRequest, makeDispute, walletFor];
  });

  const hex = () => require("crypto").randomBytes(12).toString("hex");

  /** An order that has earned, and a decided case whose cash refund is waiting to be paid. */
  const anOrderWithACashRefundWaiting = async (amountMinor: number) => {
    const fresh = await makeShop();
    const orderId = await makeOrder({
      shopId: fresh.shopId,
      paymentMethod: "Cash on Delivery",
      platformFeeMinor: 0,
      fundsHeldBy: null,
      total: 500,
      deliveredAt: "2026-11-25T10:00:00Z",
    });
    await setOrder(orderId, { cashRemittedAt: new Date("2026-11-26T09:00:00Z") });
    await syncSellerLedgerForOrder(orderId);
    const earning = (await rowsFor(orderId)).filter((row) => row.entryType === "sale_earning");
    expect(earning).toHaveLength(1);

    const caseId = hex();
    await prisma.order_cases.create({
      data: {
        id: caseId,
        orderId,
        helpRequestId: hex(),
        userId: hex(),
        shopId: fresh.shopId,
        type: "not_received",
        status: "decided",
        decisionOutcome: "full_refund",
        refundStatus: "manual_pending",
        decisionAmountMinor: amountMinor,
        openedAt: new Date("2026-12-01T09:00:00Z"),
        decidedAt: new Date("2026-12-01T09:30:00Z"),
      } as any,
    });
    await setOrder(orderId, {
      refundStatus: "manual_pending",
      refundedMinor: amountMinor,
      refundSettledBaseMinor: 0,
    });
    return { orderId, caseId, shopId: fresh.shopId };
  };

  const settle = async (caseId: string, reference: string) => {
    const { settleManualRefund } = require("../../apps/order-service/src/utils/case-decision");
    return settleManualRefund({ caseId, adminId: "admin_1", reference });
  };

  it("settles the payout, and the ledger holds the seller's reversal", async () => {
    const { orderId, caseId } = await anOrderWithACashRefundWaiting(20000);

    const settled = await settle(caseId, "VC-1");
    expect(settled.ok).toBe(true);

    const reversals = (await rowsFor(orderId)).filter((row) => row.entryType === "sale_reversal");
    expect(reversals).toHaveLength(1);
    expect(reversals[0].amountMinor).toBe(20000);
  });

  it("settles when a reversal row already sits under the key the loop is about to take", async () => {
    // The control: the same settlement with no colliding row. It settles and writes its reversal,
    // which is what proves this fixture reaches the settle path at all.

    // The order under test: the same settlement, with a reversal row already stored under the key
    // the loop will build, holding 100 minor where 20000 is owed. The insert collides, the loop
    // re-reads and still owes, and it collides again - the duplicate this case is about, made by
    // the product's own key rather than by a double.
    const under = await anOrderWithACashRefundWaiting(20000);
    // The marker is the case's own, not the control's: `caseSettledRefundEventId` is
    // `case-settled:<caseId>:<generation>` (case-decision.ts:541) and the settle appends `:<reference>`,
    // so the key the loop builds names the case being settled. Mirroring it here is safe because the
    // assertion at the end of this case proves the collision happened - a drift in that helper reds
    // this case rather than quietly passing.
    const movement = `case-settled:${under.caseId}:0:VC-1`;
    await insert("ledger_entries", {
      _id: { $oid: hex() },
      orderId: { $oid: under.orderId },
      shopId: { $oid: under.shopId },
      account: "seller",
      entryType: "sale_reversal",
      amountMinor: 100,
      direction: "debit",
      availableAt: null,
      memo: "a row that got there first",
      idempotencyKey: `order:${under.orderId}:reversal:${movement}`,
      createdAt: { $date: new Date().toISOString() },
      updatedAt: { $date: new Date().toISOString() },
    });

    let failure: { code?: unknown; message: string } | null = null;
    let settled: any = null;
    try {
      settled = await settle(under.caseId, "VC-1");
    } catch (error: any) {
      // The sentence the server gave, kept whole: it is the evidence, and a paraphrase is not.
      failure = { code: error?.code, message: String(error?.message ?? error) };
    }

    // The duplicate has to have happened for the outcome to mean anything. Every reversal attempt
    // under this key was refused, so the ledger still holds exactly the one row this case inserted -
    // 100 minor - and no second reversal. A second row here would mean the loop never collided, and
    // the settle's success would then say nothing about a duplicate at all.
    const reversals = (await rowsFor(under.orderId)).filter((row) => row.entryType === "sale_reversal");
    expect(reversals.map((row) => row.amountMinor)).toEqual([100]);

    // The write after the writer is the one that dies: the case's own refund_settled event.
    const caseEvents = await prisma.case_events.findMany({ where: { caseId: under.caseId } });
    const settlementEvents = caseEvents.filter((row: any) => row.kind === "refund_settled");

    expect({ failure, ok: settled?.ok ?? false, settlementEvents: settlementEvents.length }).toEqual({
      failure: null,
      ok: true,
      settlementEvents: 1,
    });
  });
});
