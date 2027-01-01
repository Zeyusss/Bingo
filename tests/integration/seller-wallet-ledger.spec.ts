/**
 * The seller wallet's ledger, against a real MongoDB replica set.
 *
 * Two things can only be measured here and not with a mock. The first is the race the
 * wallet's unique key decides: two syncs of one movement that run at the same moment both
 * read no row and both write, so "the same movement cannot be written twice" is, for those
 * runs, a claim about an index, and a mocked Prisma can only agree with whatever the code
 * believes. That claim covers three cases in this file and not the duplicate refusals in
 * general: "writes one row when two runs race, because the key is the database's" (:313),
 * "writes one reversal, never two and never none" (:601) and "keeps both debits, so the
 * order's reversals add up to the money that went back" (:1080). Every other case here that
 * refuses a second write is decided by the writer reading the rows it has already written,
 * and those stay green with the index removed: measured by running this file in its three
 * partitions with the index not created, where 43 of the 46 cases passed and exactly those
 * three failed. The second is the
 * re-derivation at the bottom of this file: the ledger is written from the orders,
 * so a fresh read of the orders must produce exactly the rows that are stored. A
 * ledger nobody can re-derive is a ledger nobody can trust, and the arithmetic in
 * that test is worked out by hand from the fixtures rather than by calling the
 * module that wrote them.
 *
 * Needs a replica set:
 *   MONGO_TEST_URL='mongodb://localhost:27017/bingo_test?replicaSet=rs0&directConnection=true' npm run test:integration
 *
 * Run it in partitions on a small box. The whole file in one jest process did not finish
 * on a 1 CPU / 1 GB lane - killed at 100s and again at 112s, with no summary either time -
 * while the same cases finish in about two seconds when split by describe. That is a
 * property of this box, not a failing case: every partition below was green. Until
 * somebody establishes whether master behaves the same way, do not read the stall as a
 * broken or slow suite, and do not delete cases to make it finish. Three partitions, each
 * a -t pattern against this file:
 *
 *   1. "writing an order's earning|cash on delivery|a refund after the money matured|
 *      the balance the seller reads|re-deriving the ledger from the orders|two syncs
 *      racing on one settled refund|a dispute before the seller earned anything|a dispute
 *      that is won|the same refund processed twice|a refund the ledger cannot compute"
 *   2. "keying a reversal on the refund's own id|racing syncs on different refund totals|
 *      the unattributed gap report|the coupon discount line|a partial refund on an order
 *      that is not marked refunded|cash refund settled through a case|a hold that is
 *      released|a manual refund through the dispute route|a refund that is committed but
 *      has not settled"
 *   3. "two withdrawal requests at once|a burst of withdrawal requests|twenty forced
 *      contenders|two withdrawal requests that read before either writes"
 *
 * 20 + 22 + 4 cases, which is all of them.
 */
// The route is driven for real: a real database, a real claim transaction, a real
// ledger write. Only the provider is stubbed, because there is no Stripe here and
// the question is what the order and the wallet end up saying, not what Stripe
// answers.
// The decision route writes a breadcrumb to Redis after its transaction commits, and a Redis
// command past its timeout throws exactly "Command timed out" (case-decision.ts:2879). This file
// has never needed Redis; the two-decision case below drives that route, so the client is mocked
// the way the other decision-route specs mock it - a no-op get and set - rather than standing a
// Redis up for one breadcrumb nothing reads.
// A real in-memory Redis rather than a jest.fn(): the decision path takes a lease before it
// decides, and a client that answers nothing makes every decision look like one already in
// progress ("A decision for this case is already being processed"). The shape is the one
// cancel-refused-by-decision-live.spec.ts uses for the same route.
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
  /** When the order was placed: where the release clock starts. Defaults below, before the delivery. */
  createdAt?: string;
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
    // The SALE, not the insert. The release clock starts here, so a fixture that dated it `now`
    // would be an order sold today and delivered in November - and under the sale clock every
    // credit in this file would sit fourteen days in the future and never mature, which would make
    // the whole file a set of cases about pending money that happened to pass.
    createdAt: { $date: fixture.createdAt ?? "2026-11-18T10:00:00Z" },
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

describe("writing an order's earning", () => {
  it("writes one credit, dated by the release delay, and writes nothing the second time", async () => {
    const orderId = await makeOrder();
    const first = await syncSellerLedgerForOrder(orderId);
    expect(first.written).toEqual([`order:${orderId}:earning`]);

    const second = await syncSellerLedgerForOrder(orderId);
    expect(second.written).toEqual([]);

    const rows = await rowsFor(orderId);
    expect(rows).toHaveLength(1);
    expect(rows[0].entryType).toBe("sale_earning");
    expect(rows[0].direction).toBe("credit");
    // 500.00 taken, 50.00 platform fee, so the seller is owed 450.00.
    expect(rows[0].amountMinor).toBe(45000);
    expect(rows[0].shopId).toBe(shopId);
    // The fixture's sale (2026-11-18) plus the new rung's fourteen days. The delivery floor -
    // 2026-11-25 plus the three-day buffer, 2026-11-28 - is earlier, so the sale clock is what dates
    // this credit, which is the whole point of counting from the sale rather than the delivery.
    expect(new Date(rows[0].availableAt).toISOString()).toBe("2026-12-02T10:00:00.000Z");
  });

  it("writes one row when two runs race, because the key is the database's", async () => {
    const orderId = await makeOrder();
    await Promise.all([
      syncSellerLedgerForOrder(orderId),
      syncSellerLedgerForOrder(orderId),
      syncSellerLedgerForOrder(orderId),
    ]);
    expect(await rowsFor(orderId)).toHaveLength(1);
  });

  it("writes nothing for money Stripe paid to the seller's own account", async () => {
    // The shop is created once in `beforeAll` and shared with every case in this file, so the
    // figure is read as the difference this order made to it rather than as a total the file
    // happens to have reached: `sum + earning` doubled to `sum + earning * 2` leaves the old
    // `>= 45000` green and reds this line. The difference is the order's own earning, 45000.
    const before = await paidDirectlyToSellerMinor(shopId);
    const orderId = await makeOrder({ fundsHeldBy: "seller" });
    await syncSellerLedgerForOrder(orderId);
    expect(await rowsFor(orderId)).toHaveLength(0);
    // And it is named rather than silently missing.
    expect(await paidDirectlyToSellerMinor(shopId)).toBe(before + 45000);
  });

  it("reports an order with no recorded destination as unknown instead of guessing", async () => {
    // Absent is what a failed fee write leaves behind: the checkout went on, the
    // destination was never stored, and nothing can say which side holds the
    // money without asking Stripe. Counting it as the seller's would pay out money
    // the platform holds; counting it as already paid would tell the seller they
    // have money they may not. It is excluded from both and named.
    // Sold now, because the gap report is bounded by the ledger's own start: an order placed before
    // the shop's first ledger row is out of scope by definition, and this case is about the order
    // that falls inside it.
    const orderId = await makeOrder({ fundsHeldBy: null, createdAt: new Date().toISOString() });
    await syncSellerLedgerForOrder(orderId);
    expect(await rowsFor(orderId)).toHaveLength(0);
    // Not added to the paid-directly figure, which another order on this shop
    // already feeds.
    const before = await paidDirectlyToSellerMinor(shopId);
    await syncSellerLedgerForOrder(orderId);
    expect(await paidDirectlyToSellerMinor(shopId)).toBe(before);
    const gap = await unattributedMinorForShop(shopId);
    expect(gap.minor).toBe(45000);
    expect(gap.orderIds).toContain(orderId);
  });

  it("writes nothing for a card order whose fee was never recorded", async () => {
    const orderId = await makeOrder({ platformFeeMinor: 0 });
    await syncSellerLedgerForOrder(orderId);
    expect(await rowsFor(orderId)).toHaveLength(0);
  });

  it("uses the seller's own release delay", async () => {
    // Five days, which is neither rung's number, so the date can only come from the override: the
    // sale plus five is 2026-11-30 and the delivery floor - the 25th plus the three-day buffer -
    // is the 28th, so the override is what dates the credit.
    const other = await makeShop(5);
    const orderId = await makeOrder({ shopId: other.shopId, createdAt: "2026-11-25T10:00:00Z" });
    await syncSellerLedgerForOrder(orderId);
    const rows = await rowsFor(orderId);
    expect(new Date(rows[0].availableAt).toISOString()).toBe("2026-11-30T10:00:00.000Z");
  });
});

describe("cash on delivery", () => {
  it("earns nothing until the cash is remitted, then earns it available at once", async () => {
    const orderId = await makeOrder({
      paymentMethod: "Cash on Delivery",
      platformFeeMinor: 0,
      fundsHeldBy: null,
      total: 200,
    });
    await syncSellerLedgerForOrder(orderId);
    expect(await rowsFor(orderId)).toHaveLength(0);

    await setOrder(orderId, { cashRemittedAt: new Date("2026-12-06T09:00:00Z") });
    await syncSellerLedgerForOrder(orderId);

    const rows = await rowsFor(orderId);
    expect(rows).toHaveLength(1);
    expect(rows[0].amountMinor).toBe(20000);
    expect(new Date(rows[0].availableAt).toISOString()).toBe("2026-12-06T09:00:00.000Z");
  });
});

describe("a refund after the money matured", () => {
  it("debits exactly what the refund took, and only once", async () => {
    const orderId = await makeOrder({
      total: 400,
      platformFeeMinor: 4000,
      deliveredAt: "2026-11-18T10:00:00Z",
    });
    await syncSellerLedgerForOrder(orderId);
    const earned = (await rowsFor(orderId))[0];
    expect(earned.amountMinor).toBe(36000);

    await setOrder(orderId, { refundedMinor: 10000, refundStatus: "refunded" });
    const sync = await syncSellerLedgerForOrder(orderId);
    expect(sync.written).toEqual([`order:${orderId}:reversal:1`]);

    const rows = await rowsFor(orderId);
    expect(rows).toHaveLength(2);
    const reversal = rows.find((row) => row.entryType === "sale_reversal");
    // 100.00 of 400.00 went back, so the fee keeps 3000 of its 4000 and the
    // seller keeps 27000 of the 36000 credited: 9000 comes back.
    expect(reversal.amountMinor).toBe(9000);
    expect(reversal.direction).toBe("debit");

    // A second run of the same refund writes nothing.
    const again = await syncSellerLedgerForOrder(orderId);
    expect(again.written).toEqual([]);
    expect(await rowsFor(orderId)).toHaveLength(2);
  });

  it("writes a second reversal for a second, larger refund", async () => {
    const orderId = await makeOrder({
      total: 400,
      platformFeeMinor: 4000,
      deliveredAt: "2026-11-18T10:00:00Z",
    });
    await syncSellerLedgerForOrder(orderId);
    await setOrder(orderId, { refundedMinor: 10000, refundStatus: "refunded" });
    await syncSellerLedgerForOrder(orderId);
    await setOrder(orderId, { refundedMinor: 40000, refundStatus: "refunded" });
    await syncSellerLedgerForOrder(orderId);

    const rows = await rowsFor(orderId);
    const reversals = rows.filter((row) => row.entryType === "sale_reversal");
    expect(reversals.map((row) => row.amountMinor).sort((a, b) => a - b)).toEqual([9000, 27000]);
    // The two together take back the whole credit.
    expect(reversals.reduce((sum, row) => sum + row.amountMinor, 0)).toBe(36000);
  });
});

describe("the balance the seller reads", () => {
  it("is the ledger summed, with a case's hold taken off what can be withdrawn", async () => {
    const fresh = await makeShop();
    const delivered = await makeOrder({ shopId: fresh.shopId, deliveredAt: "2026-11-25T10:00:00Z" });
    const later = await makeOrder({ shopId: fresh.shopId, deliveredAt: "2026-12-20T10:00:00Z" });
    await syncSellerLedgerForOrder(delivered);
    await syncSellerLedgerForOrder(later);

    const rows = await readShopLedger(fresh.shopId);
    const balance = walletBalanceOf(rows, {
      now: new Date("2026-12-08T12:00:00Z"),
      heldMinor: await heldMinorForShop(fresh.shopId),
      pendingRequestMinor: 0, refundReservedMinor: 0 /* stated zero: this fixture has no reserved refund */ });

    // The 2026-11-25 delivery released on 2026-12-02 - the sale clock's date, fourteen days from
    // the 2026-11-18 sale - so it is available. The 2026-12-20 one releases on the 23rd, its
    // delivery plus the three-day buffer, because the sale clock ran out long before that, and it
    // is not available.
    expect(balance.availableMinor).toBe(45000);
    expect(balance.pendingReleaseMinor).toBe(45000);
    expect(balance.grossEarnedMinor).toBe(90000);
    expect(balance.heldMinor).toBe(0);
  });

  it("holds the money of an order a case has frozen", async () => {
    const fresh = await makeShop();
    const orderId = await makeOrder({ shopId: fresh.shopId, deliveredAt: "2026-11-25T10:00:00Z" });
    await syncSellerLedgerForOrder(orderId);
    await setOrder(orderId, { fundsFrozenAt: new Date("2026-12-07T10:00:00Z"), openCaseId: hexId() });

    expect(await heldMinorForShop(fresh.shopId)).toBe(45000);
    const rows = await readShopLedger(fresh.shopId);
    const balance = walletBalanceOf(rows, {
      now: new Date("2026-12-08T12:00:00Z"),
      heldMinor: await heldMinorForShop(fresh.shopId), pendingRequestMinor: 0 /* stated zero: this fixture has no pending request */, refundReservedMinor: 0 /* stated zero: this fixture has no reserved refund */ });
    expect(balance.availableMinor).toBe(0);
  });

  it("does not hold a release that has not happened yet, so nothing is taken off twice", async () => {
    const fresh = await makeShop();
    // Relative dates, because this case's whole claim is "not yet released" and the release is
    // measured against the real clock: `heldMinorForShop` takes `Date.now()` and skips an earning
    // whose `availableAt` is still ahead, and `availableAt` is the delivery plus
    // `DEFAULT_RELEASE_DELAY_DAYS` (7). A hardcoded delivery therefore stops being "not yet" on
    // the day its own window matures, and nothing about the suite changes that day - this fixture
    // delivered 2026-12-20, its release fell due at 2026-12-27T10:00Z, and the flows lane went red
    // from that minute (passing at 09:39Z on one head and failing at 10:07Z on the next, same
    // base). Two days back puts the release five days out, so the expectation is true whenever
    // this runs, and the delivery stays in the past - a future delivery is a state the product
    // cannot produce, so a fixture using one would be lying about the shape it tests.
    const deliveredAt = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    const orderId = await makeOrder({ shopId: fresh.shopId, deliveredAt: deliveredAt.toISOString() });
    await syncSellerLedgerForOrder(orderId);
    await setOrder(orderId, { fundsFrozenAt: new Date(Date.now() - 24 * 60 * 60 * 1000) });
    expect(await heldMinorForShop(fresh.shopId)).toBe(0);
  });

  it("answers the seller's endpoint with the same figures", async () => {
    const fresh = await makeShop();
    const orderId = await makeOrder({ shopId: fresh.shopId, deliveredAt: "2026-11-25T10:00:00Z" });
    await syncSellerLedgerForOrder(orderId);

    const res: any = {
      statusCode: 0,
      body: null,
      status(code: number) {
        this.statusCode = code;
        return this;
      },
      json(payload: any) {
        this.body = payload;
        return this;
      },
    };
    await getSellerWallet({ seller: { id: fresh.sellerId } }, res, (error: any) => {
      throw error;
    });

    expect(res.statusCode).toBe(200);
    expect(res.body.wallet.grossEarnedMinor).toBe(45000);
    expect(res.body.wallet.discountMinor).toBe(0);
    // The withdrawable figure is published now, and it is the same subtraction the request
    // route enforces: this shop has earned 450.00, holds nothing and has asked for nothing,
    // so all of it is available and nothing is owed.
    expect(res.body.wallet.availableMinor).toBe(45000);
    expect(res.body.wallet.owedMinor).toBe(0);
    // The payload carries the switch (withdrawals-switch.ts), which is the admin dashboard's setting
    // now, so it is read from the row here rather than off a constant: unset is closed, and the same
    // shop reads open once an admin opens it. A literal in the payload would answer one of these two
    // and the seller's page would disagree with the endpoint the moment the switch moved.
    expect(res.body.wallet.withdrawalsOpen).toBe(false);
    await setWithdrawalsOpen(true);
    try {
      const opened = await readWallet(fresh);
      expect(opened.wallet.withdrawalsOpen).toBe(true);
    } finally {
      await setWithdrawalsOpen(null);
    }
    expect(res.body.wallet.grossEarnedMinor).toBe(45000);
    expect(res.body.wallet.currency).toBe("EGP");
    expect(res.body.statement[0].memo).toContain(orderId);
  });
});

describe("re-deriving the ledger from the orders", () => {
  it("produces exactly the rows that are stored", async () => {
    const fresh = await makeShop();

    // Worked out by hand, not by calling the module that wrote them:
    //   A 500.00 taken, 50.00 fee              -> 45000, released 12-08
    //   B 300.00 taken, 30.00 fee              -> 27000, released 12-09
    //   C destination charge                   -> nothing
    //   D cash 200.00, not remitted            -> nothing
    //   E cash 150.00, remitted 12-06          -> 15000, available 12-06
    //   F 400.00 taken, 100.00 refunded        -> 36000 credit, 9000 reversal
    //   G card, fee never recorded             -> nothing
    const a = await makeOrder({ shopId: fresh.shopId, total: 500, platformFeeMinor: 5000, deliveredAt: "2026-11-25T10:00:00Z" });
    const b = await makeOrder({ shopId: fresh.shopId, total: 300, platformFeeMinor: 3000, deliveredAt: "2026-12-06T10:00:00Z" });
    const c = await makeOrder({ shopId: fresh.shopId, fundsHeldBy: null });
    const d = await makeOrder({
      shopId: fresh.shopId,
      paymentMethod: "Cash on Delivery",
      platformFeeMinor: 0,
      fundsHeldBy: null,
      total: 200,
    });
    const e = await makeOrder({
      shopId: fresh.shopId,
      paymentMethod: "Cash on Delivery",
      platformFeeMinor: 0,
      fundsHeldBy: null,
      total: 150,
      cashRemittedAt: "2026-12-06T09:00:00Z",
    });
    // F is delivered and earns first, then the refund lands: the refund is a
    // movement of its own and has to appear as one, which is only true if the
    // credit was written before it.
    const f = await makeOrder({
      shopId: fresh.shopId,
      total: 400,
      platformFeeMinor: 4000,
      deliveredAt: "2026-11-18T10:00:00Z",
    });
    const g = await makeOrder({ shopId: fresh.shopId, platformFeeMinor: 0 });

    for (const id of [a, b, c, d, e, f, g]) {
      await syncSellerLedgerForOrder(id);
    }

    // The refund on F, after its money was already the seller's.
    await setOrder(f, { refundedMinor: 10000, refundStatus: "refunded" });
    await syncSellerLedgerForOrder(f);

    const stored = (await readShopLedger(fresh.shopId))
      .map((row) => `${row.entryType}:${row.direction}:${row.amountMinor}`)
      .sort();

    expect(stored).toEqual(
      [
        "sale_earning:credit:45000",
        "sale_earning:credit:27000",
        "sale_earning:credit:15000",
        "sale_earning:credit:36000",
        "sale_reversal:debit:9000",
      ].sort(),
    );

    // And the balance that follows from it, by hand: everything but B has matured by
    // 12-08 12:00, so 45000 + 15000 + 36000 is available - and the 9000 reversal belongs
    // to order F, whose credit is one of those matured ones, so it comes off available and
    // leaves B's unreleased 27000 alone: 87000 available, 27000 still pending.
    //
    // This expectation used to read 96000 / 18000, because the attribution was shop-wide:
    // F's reversal was absorbed by B's pending credit. That was the defect, not the
    // behaviour, and this test was pinning it.
    const balance = walletBalanceOf(await readShopLedger(fresh.shopId), {
      now: new Date("2026-12-08T12:00:00Z"),
      heldMinor: 0,
      pendingRequestMinor: 0, refundReservedMinor: 0 /* stated zero: this fixture has no reserved refund */ });
    expect(balance.availableMinor).toBe(87000);
    expect(balance.pendingReleaseMinor).toBe(27000);
    expect(balance.grossEarnedMinor).toBe(114000);
    expect(balance.reversedMinor).toBe(9000);
  });
});

describe("two syncs racing on one settled refund", () => {
  it("writes one reversal, never two and never none", async () => {
    // The reversal's key carries how many reversals the order already has, so two
    // runs can compute the same number. The unique index picks a winner; the loser
    // re-reads and finds the money already taken. A loser read as "already written"
    // would drop a real debit, and a loser that simply retried with the next number
    // would debit the same refund twice.
    const fresh = await makeShop();
    const orderId = await makeOrder({ shopId: fresh.shopId, deliveredAt: "2026-11-25T10:00:00Z" });
    await syncSellerLedgerForOrder(orderId);
    await setOrder(orderId, { refundedMinor: 10000, refundStatus: "refunded" });

    const [a, b] = await Promise.all([
      syncSellerLedgerForOrder(orderId),
      syncSellerLedgerForOrder(orderId),
    ]);

    const reversals = (await rowsFor(orderId)).filter((row) => row.entryType === "sale_reversal");
    expect(reversals).toHaveLength(1);
    expect(reversals[0].amountMinor).toBe(9000);
    expect(a.written.concat(b.written).filter((key) => key.includes("reversal"))).toEqual([
      `order:${orderId}:reversal:1`,
    ]);
  });
});

describe("a dispute before the seller earned anything", () => {
  it("writes no chargeback, because there is no credit to take back", async () => {
    // The platform collected this order and the bank took it back, but the seller
    // was never paid it: no delivery, so no earning row, so nothing in the wallet
    // to debit. `fundsHeldBy` alone would have allowed the debit - it says who
    // collected the money, not who earned it - so the gate is the credit itself.
    const fresh = await makeShop();
    const orderId = await makeOrder({
      shopId: fresh.shopId,
      deliveredAt: null,
      refundStatus: "disputed",
    });
    await syncSellerLedgerForOrder(orderId);
    expect((await rowsFor(orderId)).filter((row) => row.entryType === "chargeback_loss")).toHaveLength(0);
  });

  it("writes the chargeback when the seller had been paid", async () => {
    const fresh = await makeShop();
    const orderId = await makeOrder({ shopId: fresh.shopId, deliveredAt: "2026-11-25T10:00:00Z" });
    await syncSellerLedgerForOrder(orderId);
    await setOrder(orderId, { refundStatus: "disputed" });
    await syncSellerLedgerForOrder(orderId);
    const chargebacks = (await rowsFor(orderId)).filter((row) => row.entryType === "chargeback_loss");
    expect(chargebacks).toHaveLength(1);
    expect(chargebacks[0].amountMinor).toBe(45000);
  });
});

describe("a dispute that is won", () => {
  it("credits back exactly what the chargeback took, once", async () => {
    // The debit is right when the bank takes the money. When the dispute is won the
    // money comes back to the platform and it is the seller's again, so the debit
    // has to be reversed - otherwise the wallet carries a loss that no longer exists
    // and the seller stays short by it for good.
    const fresh = await makeShop();
    const orderId = await makeOrder({ shopId: fresh.shopId, deliveredAt: "2026-11-25T10:00:00Z" });
    await syncSellerLedgerForOrder(orderId);
    expect((await walletFor(fresh.shopId)).availableMinor).toBe(45000);

    await setOrder(orderId, { refundStatus: "disputed" });
    await syncSellerLedgerForOrder(orderId);
    expect((await walletFor(fresh.shopId)).availableMinor).toBe(0);

    // Won: the bank's dispute says so, and the money is the seller's again. The row is
    // inserted before the sync rather than after it, because the credit is planned from the
    // disputes on the order: without a dispute row the writer credits nothing, deliberately,
    // and the repair pass leaves that order for a person (#1490).
    await makeDispute(orderId, "won");
    await setOrder(orderId, { refundStatus: null });
    const first = await syncSellerLedgerForOrder(orderId);
    const replay = await syncSellerLedgerForOrder(orderId);

    const credits = (await rowsFor(orderId)).filter((row) => row.entryType === "chargeback_won");
    expect(credits).toHaveLength(1);
    expect(credits[0].amountMinor).toBe(45000);
    expect(credits[0].idempotencyKey).toBe(`order:${orderId}:chargeback:won`);
    expect(first.written).toEqual([`order:${orderId}:chargeback:won`]);
    // The same won dispute again plans nothing: the credit row is already in the order's rows,
    // so the legacy branch is skipped (legacyDebit && !legacyCredit && everyDisputeWon is false),
    // debitMinor stays 0, and chargebackWonEntryForDispute answers null for a non-positive debit.
    // The unique key is not consulted on this path at all. What it refuses is the second create
    // where a plan IS made - a dispute with its own debit, synced twice - which is the case
    // seller-ledger-legacy-chargeback-credit.spec.ts added in #1498, and that one is red when the
    // index is not there.
    expect(replay.written).toEqual([]);

    const balance = await walletFor(fresh.shopId);
    expect(balance.availableMinor).toBe(45000);
    expect(balance.grossEarnedMinor).toBe(45000);
    expect(balance.chargedBackMinor).toBe(45000);
  });
});

describe("the same refund processed twice", () => {
  it("writes one reversal and leaves the balance where it was", async () => {
    const fresh = await makeShop();
    const orderId = await makeOrder({ shopId: fresh.shopId, deliveredAt: "2026-11-25T10:00:00Z" });
    await syncSellerLedgerForOrder(orderId);
    await setOrder(orderId, { refundedMinor: 10000, refundStatus: "refunded" });

    const first = await syncSellerLedgerForOrder(orderId, {
      refundEventId: "re_twice",
      refundSettled: true,
    });
    const afterFirst = await walletFor(fresh.shopId);
    const second = await syncSellerLedgerForOrder(orderId, {
      refundEventId: "re_twice",
      refundSettled: true,
    });
    const afterSecond = await walletFor(fresh.shopId);

    expect(first.written).toEqual([`order:${orderId}:reversal:re_twice`]);
    expect(second.written).toEqual([]);
    // 500.00 less a 100.00 refund leaves 400.00 kept, so a 40.00 fee and 360.00 for
    // the seller. The second processing of the same refund changes neither.
    expect(afterFirst.availableMinor).toBe(36000);
    expect(afterSecond.availableMinor).toBe(36000);
    expect((await rowsFor(orderId)).filter((row) => row.entryType === "sale_reversal")).toHaveLength(1);
  });
});

describe("a refund the ledger cannot compute", () => {
  it("records one refusal for the movement, even when two syncs race", async () => {
    // The order's platform fee was never recorded, so neither the earning nor a
    // settled refund's share can be computed. The money went back and the wallet
    // cannot say how much of it was the seller's: that is a recorded refusal, not a
    // skip, and two runs racing it still leave one row.
    const fresh = await makeShop();
    const orderId = await makeOrder({ shopId: fresh.shopId, deliveredAt: "2026-11-25T10:00:00Z" });
    await prisma.orders.update({
      where: { id: orderId },
      // 0 is the state a card order is in when its fee was never recorded: the
      // column defaults to 0 and the write that records the fee never ran.
      data: { platformFeeMinor: 0, refundedMinor: 10000, refundStatus: "refunded" },
    });

    const results = await Promise.all([
      syncSellerLedgerForOrder(orderId, { refundEventId: "re_unknown", refundSettled: true }),
      syncSellerLedgerForOrder(orderId, { refundEventId: "re_unknown", refundSettled: true }),
    ]);

    const refusals = await prisma.ledger_refusals.findMany({ where: { orderId } });
    expect(refusals).toHaveLength(1);
    expect(refusals[0].reason).toBe("earning-unknown");
    expect(refusals[0].movementKey).toBe(`order:${orderId}:reversal`);
    // Both runs report it, because both refused to write the movement.
    expect(
      results.flatMap((result) => (result.refusals ?? []).map((refusal) => refusal.reason)),
    ).toEqual(["earning-unknown", "earning-unknown"]);
    // Nothing was credited: with no recorded fee there is no earning to write.
    expect(await rowsFor(orderId)).toHaveLength(0);
  });
});

describe("two withdrawal requests at once", () => {
  it("commits one and refuses the other, because the balance check and the insert cannot be separated", async () => {
    // The hole this closes: the decision reads the balance once, so two requests made
    // together both see 100.00 available and both pass "amount <= available". Two distinct
    // idempotency keys are two distinct requests, so the unique key does not stop the
    // second - 200.00 would be committed against a 100.00 balance. The commit bumps the
    // shop's hold document inside the transaction, Mongo aborts one of the two, and the
    // retry re-reads the pending rows and refuses.
    const fresh = await makeShop();
    // A cash order whose money reached the platform: the seller's 100.00 is available now.
    const orderId = await makeOrder({
      shopId: fresh.shopId,
      total: 100,
      platformFeeMinor: 0,
      paymentMethod: "Cash on Delivery",
      fundsHeldBy: null,
      cashRemittedAt: "2026-11-20T10:00:00Z",
    });
    await syncSellerLedgerForOrder(orderId);

    const capMinor = (await walletFor(fresh.shopId)).availableMinor;
    expect(capMinor).toBe(10000);

    // The destination the commit re-reads inside its transaction. This case is about the hold document
    // and the balance check, not about a destination's cooling window, so this one opened an hour ago.
    const methodId = await payoutMethodFor(fresh);

    const request = (idempotencyKey: string) => ({
      shopId: fresh.shopId,
      sellerId: fresh.sellerId,
      amountMinor: 10000,
      currency: "EGP",
      methodId,
      methodType: "vodafone",
      methodIdentifierHash: "hash_race",
      methodMasked: "•••• 5678",
      status: "pending",
      requestedAt: new Date(),
      idempotencyKey,
    });

    const [first, second] = await Promise.all([
      commitWithdrawalRequest(request("race-key-0001"), "race-key-0001", {
        shopId: fresh.shopId,
        capMinor,
      }),
      commitWithdrawalRequest(request("race-key-0002"), "race-key-0002", {
        shopId: fresh.shopId,
        capMinor,
      }),
    ]);

    const outcomes = [first, second];
    expect(outcomes.filter((outcome) => outcome.ok)).toHaveLength(1);
    expect(outcomes.filter((outcome) => !outcome.ok)).toHaveLength(1);
    expect(outcomes.find((outcome) => !outcome.ok)?.reason).toBe("no-headroom");

    const rows = await prisma.withdrawal_requests.findMany({ where: { shopId: fresh.shopId } });
    expect(rows).toHaveLength(1);
    expect(rows[0].amountMinor).toBe(10000);

    // And the wallet agrees: the one committed request is what stands between the seller
    // and the balance, so nothing is available to ask for again.
    const after = walletBalanceOf(await readShopLedger(fresh.shopId), {
      now: new Date("2026-12-08T12:00:00Z"),
      heldMinor: await heldMinorForShop(fresh.shopId),
      pendingRequestMinor: 10000, refundReservedMinor: 0 /* stated zero: this fixture has no reserved refund */ });
    expect(after.availableMinor).toBe(0);
  });
});

describe("a burst of withdrawal requests with room for all of them", () => {
  it("accepts every request a seller's own burst produces, and tells none to come back", async () => {
    // This guards the per-process queue and the seller's experience, NOT the hold
    // document. The ten run one at a time inside this process, each read sees the previous
    // insert, and the serialization point is never touched - delete the bump and this case
    // still passes. The case that guards the hold document is the tight-cap one below
    // ("commits one and refuses the other, because the balance check and the insert cannot
    // be separated"), which forces the overlap through the barrier hook.
    //
    // What it is for: with the money there and the requests colliding, the losers used to
    // exhaust their attempts and be told "another withdrawal request for this shop is being
    // written right now". Ten requests of 100.00 against 1000.00 available must all commit,
    // and a seller must never be told to come back when the answer is simply yes.
    //
    // The queue is per process, and that is the caveat to carry: in a deployment with
    // several, one seller's burst splits across them, the queue does not apply, and what is
    // left is the hold document plus the retry backoff. This case is one process, so it
    // cannot say anything about that.
    const fresh = await makeShop();

    // The destination the commit re-reads inside its transaction. This case is about the commit and
    // the cap, not about a destination's cooling window, so this one opened an hour ago.
    const methodId = await payoutMethodFor(fresh);
    const orderId = await makeOrder({
      shopId: fresh.shopId,
      total: 1000,
      platformFeeMinor: 0,
      paymentMethod: "Cash on Delivery",
      fundsHeldBy: null,
      cashRemittedAt: "2026-11-20T10:00:00Z",
    });
    await syncSellerLedgerForOrder(orderId);
    const capMinor = (await walletFor(fresh.shopId)).availableMinor;
    expect(capMinor).toBe(100000);

    const request = (index: number) => ({
      shopId: fresh.shopId,
      sellerId: fresh.sellerId,
      amountMinor: 10000,
      currency: "EGP",
      methodId,
      methodType: "vodafone",
      methodIdentifierHash: "hash_burst",
      methodMasked: "•••• 5678",
      status: "pending",
      requestedAt: new Date(),
      idempotencyKey: `burst-key-000${index}`,
    });

    const outcomes = await Promise.all(
      Array.from({ length: 10 }, (_unused, index) =>
        commitWithdrawalRequest(request(index), `burst-key-000${index}`, {
          shopId: fresh.shopId,
          capMinor,
        }),
      ),
    );

    const refused = outcomes.filter((outcome) => !outcome.ok);
    expect(refused.map((outcome) => outcome.reason)).toEqual([]);
    expect(outcomes.filter((outcome) => outcome.ok)).toHaveLength(10);

    const rows = await prisma.withdrawal_requests.findMany({ where: { shopId: fresh.shopId } });
    expect(rows).toHaveLength(10);
    const committed = rows.reduce((total: number, row: any) => total + Number(row.amountMinor), 0);
    expect(committed).toBe(100000);
    expect(committed).toBeLessThanOrEqual(capMinor);
  });
});

describe("twenty forced contenders at one shop", () => {
  it("commits all twenty, and never past the cap", async () => {
    // Twenty at a size no seller produces, with the queue bypassed so every transaction's
    // snapshot precedes every commit: the worst shape this design can be asked to carry,
    // and the shape the attempt count was measured against. At eight attempts 19 runs of 20
    // refused at least one of them busy; at sixteen all twenty commit, so this asserts all
    // twenty rather than the money invariant alone. The invariant is asserted too - the
    // committed total must never pass the cap.
    const fresh = await makeShop();

    // The destination the commit re-reads inside its transaction. This case is about the commit and
    // the cap, not about a destination's cooling window, so this one opened an hour ago.
    const methodId = await payoutMethodFor(fresh);
    const orderId = await makeOrder({
      shopId: fresh.shopId,
      total: 2000,
      platformFeeMinor: 0,
      paymentMethod: "Cash on Delivery",
      fundsHeldBy: null,
      cashRemittedAt: "2026-11-20T10:00:00Z",
    });
    await syncSellerLedgerForOrder(orderId);
    const capMinor = (await walletFor(fresh.shopId)).availableMinor;
    expect(capMinor).toBe(200000);

    const contenders = 20;
    const request = (index: number) => ({
      shopId: fresh.shopId,
      sellerId: fresh.sellerId,
      amountMinor: 10000,
      currency: "EGP",
      methodId,
      methodType: "vodafone",
      methodIdentifierHash: "hash_storm",
      methodMasked: "•••• 5678",
      status: "pending",
      requestedAt: new Date(),
      idempotencyKey: `storm-key-${String(index).padStart(4, "0")}`,
    });

    let arrived = 0;
    let release: (() => void) | null = null;
    const allIn = new Promise<void>((resolve) => {
      release = resolve;
    });
    const barrier = async () => {
      arrived += 1;
      if (arrived > contenders) return; // a retry passes straight through
      if (arrived === contenders) release?.();
      await allIn;
    };

    const outcomes = await Promise.all(
      Array.from({ length: contenders }, (_unused, index) =>
        commitWithdrawalRequest(
          request(index),
          `storm-key-${String(index).padStart(4, "0")}`,
          { shopId: fresh.shopId, capMinor },
          undefined,
          { afterPendingRead: barrier },
        ),
      ),
    );

    const rows = await prisma.withdrawal_requests.findMany({ where: { shopId: fresh.shopId } });
    const committed = rows.reduce((total: number, row: any) => total + Number(row.amountMinor), 0);
    const accepted = outcomes.filter((outcome) => outcome.ok).length;

    expect(committed).toBeLessThanOrEqual(capMinor);
    expect(rows).toHaveLength(accepted);
    // Nothing was committed that the caller was told had failed, and nothing was told it
    // succeeded without a row.
    expect(accepted).toBe(rows.length);
    // And with sixteen attempts, every one of them is accepted: none is told to come back
    // later when the money is there for it.
    expect(outcomes.filter((outcome) => !outcome.ok).map((outcome) => outcome.reason)).toEqual([]);
    expect(accepted).toBe(contenders);
    expect(rows).toHaveLength(contenders);
    expect(committed).toBe(contenders * 10000);
  });
});

describe("two withdrawal requests that read before either writes", () => {
  it("commits one, because the bump is what stops the second - not the timing", async () => {
    // The case above usually passes without the serialization point, and that is why this
    // one exists: two calls made in a row are offset by the round trip that creates the
    // shop's hold row, so the loser reads a pending total that already includes the winner
    // and refuses for the ordinary reason. Deleting the bump would leave that case green.
    //
    // Here both transactions are held after their pending read until each has read, so
    // both snapshots precede both commits. Only the bump can then stop the second: its
    // write collides with the winner's committed version, Mongo aborts it, and the retry
    // re-reads and refuses. Remove the bump and this case writes two rows every run.
    const fresh = await makeShop();

    // The destination the commit re-reads inside its transaction. This case is about the commit and
    // the cap, not about a destination's cooling window, so this one opened an hour ago.
    const methodId = await payoutMethodFor(fresh);
    const orderId = await makeOrder({
      shopId: fresh.shopId,
      total: 100,
      platformFeeMinor: 0,
      paymentMethod: "Cash on Delivery",
      fundsHeldBy: null,
      cashRemittedAt: "2026-11-20T10:00:00Z",
    });
    await syncSellerLedgerForOrder(orderId);
    const capMinor = (await walletFor(fresh.shopId)).availableMinor;
    expect(capMinor).toBe(10000);

    const request = (idempotencyKey: string) => ({
      shopId: fresh.shopId,
      sellerId: fresh.sellerId,
      amountMinor: 10000,
      currency: "EGP",
      methodId,
      methodType: "vodafone",
      methodIdentifierHash: "hash_overlap",
      methodMasked: "•••• 5678",
      status: "pending",
      requestedAt: new Date(),
      idempotencyKey,
    });

    let arrived = 0;
    let release: (() => void) | null = null;
    const bothRead = new Promise<void>((resolve) => {
      release = resolve;
    });
    const barrier = async () => {
      arrived += 1;
      if (arrived > 2) return; // a retry passes straight through
      if (arrived === 2) release?.();
      await bothRead;
    };

    const [first, second] = await Promise.all([
      commitWithdrawalRequest(request("overlap-key-0001"), "overlap-key-0001", {
        shopId: fresh.shopId,
        capMinor,
      }, undefined, { afterPendingRead: barrier }),
      commitWithdrawalRequest(request("overlap-key-0002"), "overlap-key-0002", {
        shopId: fresh.shopId,
        capMinor,
      }, undefined, { afterPendingRead: barrier }),
    ]);

    expect(arrived).toBeGreaterThanOrEqual(2);
    const winners = [first, second].filter((outcome) => outcome.ok);
    const losers = [first, second].filter((outcome) => !outcome.ok);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(losers[0].reason).toBe("no-headroom");
    // The loser lost the conflict and retried: an attempt count of one would mean it was
    // refused by its own read, which is the timing this case exists to rule out.
    expect(losers[0].attempts).toBeGreaterThanOrEqual(2);

    const rows = await prisma.withdrawal_requests.findMany({ where: { shopId: fresh.shopId } });
    expect(rows).toHaveLength(1);
    expect(rows[0].amountMinor).toBe(10000);
  });
});

describe("keying a reversal on the refund's own id", () => {
  it("writes one row per refund event and none for a replay", async () => {
    const fresh = await makeShop();
    const orderId = await makeOrder({ shopId: fresh.shopId, deliveredAt: "2026-11-25T10:00:00Z" });
    await syncSellerLedgerForOrder(orderId);
    await setOrder(orderId, { refundedMinor: 10000, refundStatus: "refunded" });

    const first = await syncSellerLedgerForOrder(orderId, { refundEventId: "re_aaa" });
    expect(first.written).toEqual([`order:${orderId}:reversal:re_aaa`]);

    // The same event again is the same movement: the unique key refuses it.
    const replay = await syncSellerLedgerForOrder(orderId, { refundEventId: "re_aaa" });
    expect(replay.written).toEqual([]);

    // A second, larger refund of the same payment is a different event with its
    // own id, so it gets its own row and its own amount.
    await setOrder(orderId, { refundedMinor: 40000, refundStatus: "refunded" });
    const second = await syncSellerLedgerForOrder(orderId, { refundEventId: "re_bbb" });
    expect(second.written).toEqual([`order:${orderId}:reversal:re_bbb`]);

    const reversals = (await rowsFor(orderId)).filter((row) => row.entryType === "sale_reversal");
    expect(reversals.map((row) => row.amountMinor).sort((a, b) => a - b)).toEqual([9000, 27000]);
  });
});

describe("racing syncs on different refund totals", () => {
  it("keeps both debits, so the order's reversals add up to the money that went back", async () => {
    // The case the earlier race test could not bite: both racers there carried the
    // same total, so a loser that dropped its debit looked identical to a winner
    // that had already written it. Here the second refund is larger, and the pair
    // of reversals has to add up to what the buyer got back.
    const fresh = await makeShop();
    const orderId = await makeOrder({ shopId: fresh.shopId, deliveredAt: "2026-11-25T10:00:00Z" });
    await syncSellerLedgerForOrder(orderId);

    await setOrder(orderId, { refundedMinor: 10000, refundStatus: "refunded" });
    await Promise.all([syncSellerLedgerForOrder(orderId), syncSellerLedgerForOrder(orderId)]);

    await setOrder(orderId, { refundedMinor: 40000, refundStatus: "refunded" });
    await Promise.all([syncSellerLedgerForOrder(orderId), syncSellerLedgerForOrder(orderId)]);

    const reversals = (await rowsFor(orderId)).filter((row) => row.entryType === "sale_reversal");
    expect(reversals.map((row) => row.amountMinor).sort((a, b) => a - b)).toEqual([9000, 27000]);
    expect(reversals.reduce((sum, row) => sum + row.amountMinor, 0)).toBe(36000);
  });
});

describe("the unattributed gap report", () => {
  it("reports nothing for a shop whose ledger never started", async () => {
    // No ledger rows means the wallet has never counted anything for this shop, so
    // there is no scope to report a gap against - and the unbounded read over every
    // Paid order the shop ever had is exactly what this case exists to prevent.
    const fresh = await makeShop();
    // No destination, so an unbounded read would have picked this order up and
    // reported a gap. That is what makes the case bite: with fundsHeldBy left at
    // its default the old read also skipped it and the zeros proved nothing.
    await makeOrder({ shopId: fresh.shopId, fundsHeldBy: null, deliveredAt: "2026-11-25T10:00:00Z" });
    const gap = await unattributedMinorForShop(fresh.shopId);
    expect(gap).toEqual({ minor: 0, count: 0, orderIds: [] });
  });

  it("counts every match while capping the ids it returns", async () => {
    const fresh = await makeShop();
    // One earned order starts the ledger; then a run of orders whose destination
    // was never recorded.
    const earningOrder = await makeOrder({ shopId: fresh.shopId, deliveredAt: "2026-11-25T10:00:00Z" });
    await syncSellerLedgerForOrder(earningOrder);
    // Sold after the ledger's first row, which is the report's own start - read from the clock after
    // the sync rather than before it, so the boundary is crossed in the direction the case needs.
    const soldAt = new Date().toISOString();
    for (let i = 0; i < 25; i += 1) {
      await makeOrder({
        shopId: fresh.shopId,
        fundsHeldBy: null,
        deliveredAt: "2026-11-25T10:00:00Z",
        createdAt: soldAt,
      });
    }
    const gap = await unattributedMinorForShop(fresh.shopId);
    expect(gap.count).toBe(25);
    expect(gap.orderIds).toHaveLength(20);
    expect(gap.minor).toBe(25 * 45000);
  });
});

describe("a settled partial refund from the provider webhook", () => {
  it.each([false, true])("retries a failed reversal without counting it twice (multi-shop: %s)", async (multiShop) => {
    const fresh = await makeShop();
    const orderId = await makeOrder({ shopId: fresh.shopId });
    const intentId = `pi_${orderId}`;
    const refundId = `re_${orderId}`;
    const eventId = `evt_${orderId}`;
    const sibling = multiShop ? await makeShop() : null;
    const siblingId = sibling ? await makeOrder({ shopId: sibling.shopId }) : null;
    if (siblingId) {
      await setOrder(siblingId, { paymentIntentId: intentId, createdAt: new Date("2026-12-12T22:00:00Z") });
      await syncSellerLedgerForOrder(siblingId);
    }
    const movedPerOrder = siblingId ? 5000 : 10000;
    await setOrder(orderId, { paymentIntentId: intentId });
    await syncSellerLedgerForOrder(orderId);

    const { stripe } = require("../../apps/order-service/src/controllers/order/shared");
    const redis = require("@packages/libs/redis").default;
    const construct = jest.spyOn(stripe.webhooks, "constructEvent").mockReturnValue({
      id: eventId, type: "charge.refunded",
      data: { object: {
        id: `ch_${orderId}`, payment_intent: intentId, amount_refunded: 10000, currency: "egp",
        refunds: { has_more: false, data: [{ id: refundId, amount: 10000, status: "succeeded", metadata: siblingId ? {} : { orderId } }] },
      } },
    });
    const { RELEASE_IF_OURS } = require("@packages/libs/cron-lock");
    const eventKey = `stripe-event:${eventId}`;
    const claims = new Map<string, string>();
    const set = jest.spyOn(redis, "set").mockImplementation(
      async (...args: unknown[]) => {
        const [key, value, , , condition] = args;
        if (typeof key !== "string" || typeof value !== "string") throw new Error("unexpected claim write");
        if (condition === "NX" && claims.has(key)) return null;
        claims.set(key, value);
        return "OK";
      },
    );
    const get = jest.spyOn(redis, "get").mockImplementation(async (...args: unknown[]) => {
      const [key] = args;
      if (typeof key !== "string") throw new Error("unexpected claim read");
      return claims.get(key) ?? null;
    });
    const ttl = jest.spyOn(redis, "ttl").mockResolvedValue(59);
    const release = jest.spyOn(redis, "eval").mockImplementation(
      async (...args: unknown[]) => {
        const [script, keyCount, key, owner] = args;
        if (script !== RELEASE_IF_OURS || keyCount !== 1 || typeof key !== "string" || typeof owner !== "string") {
          throw new Error("unexpected claim release");
        }
        if (claims.get(key) !== owner) return 0;
        return claims.delete(key) ? 1 : 0;
      },
    );
    const { createOrder } = require("../../apps/order-service/src/controllers/order/orders");
    const deliver = async () => {
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
      const next = jest.fn();
      await createOrder({ headers: { "stripe-signature": "mocked" } }, res, next);
      return { res, next };
    };
    const state = (id = orderId) => prisma.orders.findUnique({ where: { id }, select: {
      refundedMinor: true, refundSettledMinor: true, refundSettledIds: true,
    } });
    try {
      const before = await state();
      const siblingBefore = siblingId ? await state(siblingId) : null;
      const validator = await prisma.$runCommandRaw({
        collMod: "ledger_entries",
        validator: { idempotencyKey: { $ne: `order:${siblingId ?? orderId}:reversal:${refundId}` } },
        validationLevel: "strict",
        validationAction: "error",
      });
      expect(validator.ok).toBe(1);
      let failed: Awaited<ReturnType<typeof deliver>>;
      try {
        failed = await deliver();
      } finally {
        await prisma.$runCommandRaw({ collMod: "ledger_entries", validator: {} });
      }
      expect(await state()).toEqual(before);
      if (siblingId) {
        expect(await state(siblingId)).toEqual(siblingBefore);
        expect((await rowsFor(siblingId)).map((row) => row.entryType)).toEqual(["sale_earning"]);
      }
      expect((await rowsFor(orderId)).map((row) => row.entryType)).toEqual(["sale_earning"]);
      expect(failed.next).toHaveBeenCalledWith(expect.any(Error));
      expect(failed.res.status).not.toHaveBeenCalled();
      const firstOwner = set.mock.calls[0][1];
      expect(release).toHaveBeenCalledWith(RELEASE_IF_OURS, 1, eventKey, firstOwner);
      expect(claims.has(eventKey)).toBe(false);
      expect(set).not.toHaveBeenCalledWith(eventKey, "processed", "EX", 86400);

      const retried = await deliver();
      expect(retried.next).not.toHaveBeenCalled();
      expect(retried.res.status).toHaveBeenCalledWith(200);
      const nextOwner = set.mock.calls[1][1];
      expect(set).toHaveBeenNthCalledWith(2, eventKey, nextOwner, "EX", 60, "NX");
      expect(nextOwner).not.toBe(firstOwner);
      expect(claims.get(eventKey)).toBe("processed");
      const settled = { refundedMinor: movedPerOrder, refundSettledMinor: movedPerOrder, refundSettledIds: [refundId] };
      expect(await state()).toEqual(settled);
      const rows = await rowsFor(orderId);
      expect(rows.filter((row) => row.entryType === "sale_reversal")).toEqual([
        expect.objectContaining({ direction: "debit", amountMinor: movedPerOrder * 0.9 }),
      ]);
      expect((await walletFor(fresh.shopId)).availableMinor).toBe(45000 - movedPerOrder * 0.9);
      const siblingRows = siblingId ? await rowsFor(siblingId) : null;
      if (siblingId) {
        expect(await state(siblingId)).toEqual(settled);
        expect(siblingRows?.filter((row) => row.entryType === "sale_reversal")).toEqual([
          expect.objectContaining({ direction: "debit", amountMinor: 4500 }),
        ]);
      }

      // Simulate the processed key being lost. The same event reaches Mongo again,
      // rather than being short-circuited by Redis, and must move no money.
      claims.delete(eventKey);
      set.mockClear();
      const replayed = await deliver();
      expect(set).toHaveBeenNthCalledWith(1, eventKey, expect.any(String), "EX", 60, "NX");
      expect(claims.get(eventKey)).toBe("processed");
      expect(replayed.next).not.toHaveBeenCalled();
      expect(replayed.res.status).toHaveBeenCalledWith(200);
      expect(await state()).toEqual(settled);
      if (siblingId) {
        expect(await state(siblingId)).toEqual(settled);
        expect(await rowsFor(siblingId)).toEqual(siblingRows);
      }
      expect(await rowsFor(orderId)).toEqual(rows);
    } finally {
      construct.mockRestore();
      set.mockRestore();
      get.mockRestore();
      ttl.mockRestore();
      release.mockRestore();
    }
  });

  it("debits only the settled portion of a larger refund reservation", async () => {
    const fresh = await makeShop();
    const orderId = await makeOrder({ shopId: fresh.shopId });
    const intentId = `pi_${orderId}`;
    const refundId = `re_${orderId}`;
    await setOrder(orderId, { paymentIntentId: intentId });
    await syncSellerLedgerForOrder(orderId);
    await setOrder(orderId, { refundStatus: "manual_pending", refundedMinor: 20000, refundSettledMinor: 0 });
    const { stripe } = require("../../apps/order-service/src/controllers/order/shared");
    const redis = require("@packages/libs/redis").default;
    const construct = jest.spyOn(stripe.webhooks, "constructEvent").mockReturnValue({
      id: `evt_${orderId}`, type: "charge.refunded",
      data: { object: {
        id: `ch_${orderId}`, payment_intent: intentId, amount_refunded: 10000, currency: "egp",
        refunds: { has_more: false, data: [{ id: refundId, amount: 10000, status: "succeeded", metadata: { orderId } }] },
      } },
    });
    const set = jest.spyOn(redis, "set").mockResolvedValue("OK");
    try {
      const { createOrder } = require("../../apps/order-service/src/controllers/order/orders");
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
      const next = jest.fn();
      await createOrder({ headers: { "stripe-signature": "mocked" } }, res, next);
      expect(next).not.toHaveBeenCalled();
      expect(res.status).toHaveBeenCalledWith(200);
      expect(await prisma.orders.findUnique({ where: { id: orderId } })).toMatchObject({
        refundStatus: "manual_pending", refundedMinor: 20000, refundSettledMinor: 10000,
      });
      expect((await rowsFor(orderId)).filter((row) => row.entryType === "sale_reversal")).toEqual([
        expect.objectContaining({ direction: "debit", amountMinor: 9000 }),
      ]);
      const writer = require("../../apps/order-service/src/utils/seller-ledger-write");
      expect(await writer.reservedRefundHoldMinorForShop(fresh.shopId)).toBe(9000);
    } finally {
      construct.mockRestore();
      set.mockRestore();
    }
  });
});

it("only exposes the latest refund case's recorded close reason on seller order detail", async () => {
  const shop = await makeShop();
  const orderId = await makeOrder({ shopId: shop.shopId });
  await setOrder(orderId, { refundStatus: null, chargebackLostMinor: 50000 });
  const { getOrderDetails } = require("../../apps/order-service/src/controllers/order/orders");
  const read = async () => {
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
    const next = jest.fn();
    await getOrderDetails({ params: { id: orderId }, role: "seller", seller: { id: shop.sellerId } }, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    return res.json.mock.calls[0][0].order;
  };
  const makeCase = (decidedAt: string, fields: Record<string, unknown>) =>
    prisma.order_cases.create({
      data: {
        orderId,
        shopId: shop.shopId,
        userId: hexId(),
        helpRequestId: hexId(),
        type: "not_received",
        status: "decided",
        decidedAt: new Date(decidedAt),
        ...fields,
      },
    });

  expect((await read()).refundCaseCloseReason).toBeNull();

  // A close written before the column existed carries only prose. The seller's card must not
  // read a reason out of a sentence, so this row claims nothing.
  await makeCase("2026-12-08T12:00:00Z", {
    refundStatus: "manual_settled",
    refundReference:
      "not paid by hand: the bank returned this payment to the buyer through a chargeback, so the case was closed as settled without a hand payout",
  });
  expect((await read()).refundCaseCloseReason).toBeNull();

  // The structured close, with an operator reference beside it that must not travel.
  await makeCase("2026-12-09T12:00:00Z", {
    refundStatus: "manual_settled",
    refundCloseReason: "chargeback_closed_without_payout",
    refundReference: "private-transfer-reference",
  });
  const closed = await read();
  expect(closed.refundCaseCloseReason).toBe("chargeback_closed_without_payout");
  expect(JSON.stringify(closed)).not.toContain("private-transfer-reference");

  // A newer refund case that records no close reason wins, so the older case's reason is not
  // borrowed for it.
  await makeCase("2026-12-10T12:00:00Z", { refundStatus: "manual_pending" });
  expect((await read()).refundCaseCloseReason).toBeNull();
});

describe("the coupon discount line", () => {
  it("contributes nothing for a fully refunded order, and half for a half-refunded one", async () => {
    // A coupon comes out of the seller's money, so the line follows what the seller
    // kept: a full refund leaves them nothing to carry, and a half refund leaves
    // half the discount on their side. Dropping the whole line for any refund, as
    // the first cut did, understated a cost the seller still carries.
    const fresh = await makeShop();
    const full = await makeOrder({ shopId: fresh.shopId, deliveredAt: "2026-11-25T10:00:00Z" });
    await syncSellerLedgerForOrder(full);
    await setOrder(full, { discountAmount: 50, refundedMinor: 50000, refundStatus: "refunded" });

    const half = await makeOrder({ shopId: fresh.shopId, deliveredAt: "2026-11-25T10:00:00Z" });
    await syncSellerLedgerForOrder(half);
    await setOrder(half, { discountAmount: 100, refundedMinor: 25000, refundStatus: "refunded" });

    const kept = await makeOrder({ shopId: fresh.shopId, deliveredAt: "2026-11-25T10:00:00Z" });
    await syncSellerLedgerForOrder(kept);
    await setOrder(kept, { discountAmount: 20 });

    // 50.00 fully refunded -> 0; 100.00 half refunded -> 50.00; 20.00 kept -> 20.00.
    expect(await discountMinorForShop(fresh.shopId)).toBe(0 + 5000 + 2000);
  });
});

describe("a chargeback opened by the provider webhook", () => {
  it("does not acknowledge the event until the dispute and wallet debit commit together", async () => {
    const fresh = await makeShop();
    const orderId = await makeOrder({ shopId: fresh.shopId });
    const intentId = `pi_${orderId}`;
    const disputeId = `dp_${orderId}`;
    const eventId = `evt_${orderId}`;
    await setOrder(orderId, { paymentIntentId: intentId });
    await syncSellerLedgerForOrder(orderId);

    const { stripe } = require("../../apps/order-service/src/controllers/order/shared");
    const redis = require("@packages/libs/redis").default;
    const construct = jest.spyOn(stripe.webhooks, "constructEvent").mockReturnValue({
      id: eventId, type: "charge.dispute.created",
      data: { object: { id: disputeId, payment_intent: intentId, amount: 50000, currency: "egp" } },
    });
    const set = jest.spyOn(redis, "set").mockResolvedValue("OK");
    const release = jest.spyOn(redis, "eval").mockResolvedValue(1);
    const { createOrder } = require("../../apps/order-service/src/controllers/order/orders");
    const deliver = async () => {
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
      const next = jest.fn();
      await createOrder({ headers: { "stripe-signature": "mocked" } }, res, next);
      return { res, next };
    };
    try {
      const validator = await prisma.$runCommandRaw({
        collMod: "ledger_entries",
        validator: { idempotencyKey: { $ne: `order:${orderId}:chargeback:${disputeId}` } },
        validationLevel: "strict",
        validationAction: "error",
      });
      expect(validator.ok).toBe(1);
      let failed: Awaited<ReturnType<typeof deliver>>;
      try {
        failed = await deliver();
      } finally {
        await prisma.$runCommandRaw({ collMod: "ledger_entries", validator: {} });
      }

      expect(failed.next).toHaveBeenCalledWith(expect.any(Error));
      expect(failed.res.status).not.toHaveBeenCalled();
      expect(release).toHaveBeenCalledWith(expect.any(String), 1, `stripe-event:${eventId}`, set.mock.calls[0][1]);
      expect(set).not.toHaveBeenCalledWith(`stripe-event:${eventId}`, "processed", "EX", 86400);
      expect(await prisma.chargeback_disputes.count({ where: { orderId } })).toBe(0);
      expect(await prisma.order_events.count({ where: { orderId, kind: "chargeback_opened" } })).toBe(0);
      expect(await prisma.orders.findUnique({ where: { id: orderId } })).toMatchObject({
        refundStatus: null,
        needsReconciliationAt: null,
      });
      expect((await rowsFor(orderId)).map((row) => row.entryType)).toEqual(["sale_earning"]);

      const retried = await deliver();
      expect(retried.next).not.toHaveBeenCalled();
      expect(retried.res.status).toHaveBeenCalledWith(200);
      expect(set).toHaveBeenCalledWith(`stripe-event:${eventId}`, "processed", "EX", 86400);
      expect(await prisma.chargeback_disputes.count({ where: { orderId, disputeId, state: "open" } })).toBe(1);
      expect(await prisma.order_events.count({ where: { orderId, kind: "chargeback_opened" } })).toBe(1);
      expect(await prisma.orders.findUnique({ where: { id: orderId } })).toMatchObject({ refundStatus: "disputed" });
      expect((await rowsFor(orderId)).filter((row) => row.entryType === "chargeback_loss")).toEqual([
        expect.objectContaining({ direction: "debit", amountMinor: 45000 }),
      ]);
      expect((await walletFor(fresh.shopId)).availableMinor).toBe(0);

      const noticeCount = () => prisma.notifications.count({
        where: { receiverId: fresh.sellerId, title: "Chargeback opened" },
      });
      expect(await noticeCount()).toBe(1);

      // Force the same id through once more as if the process had lost its cache
      // after the DB commit. The database, not the stubbed cache, must dedupe it.
      const replayed = await deliver();
      expect(replayed.next).not.toHaveBeenCalled();
      expect(replayed.res.status).toHaveBeenCalledWith(200);
      expect(await noticeCount()).toBe(1);
      expect(await prisma.chargeback_disputes.count({ where: { orderId, disputeId } })).toBe(1);
      expect(await prisma.order_events.count({ where: { orderId, kind: "chargeback_opened" } })).toBe(1);
      expect(await prisma.chargeback_caps.findUnique({ where: { orderId } })).toMatchObject({ takenMinor: 45000 });
      expect((await rowsFor(orderId)).filter((row) => row.entryType === "chargeback_loss")).toEqual([
        expect.objectContaining({ direction: "debit", amountMinor: 45000 }),
      ]);
      expect((await walletFor(fresh.shopId)).availableMinor).toBe(0);

      // Use the same close path a real win would use, then force the old open to
      // run once more with the same cache bypass. The open must not re-hold it.
      const openedEvent = construct.mock.results[0].value;
      construct.mockReturnValueOnce({
        id: `${eventId}_won`, type: "charge.dispute.closed",
        data: { object: { ...openedEvent.data.object, status: "won" } },
      });
      const won = await deliver();
      expect(won.next).not.toHaveBeenCalled();
      expect(won.res.status).toHaveBeenCalledWith(200);
      const readState = () => prisma.orders.findUnique({ where: { id: orderId }, select: {
        refundStatus: true, needsReconciliationAt: true, chargebackDisputeId: true,
      } });
      const afterWin = await readState();
      expect(afterWin).toMatchObject({ refundStatus: null, needsReconciliationAt: null });
      const afterWinRows = await rowsFor(orderId);
      expect(afterWinRows.filter((row) => row.entryType === "chargeback_won")).toEqual([
        expect.objectContaining({ direction: "credit", amountMinor: 45000 }),
      ]);
      const lateOpen = await deliver();
      expect(lateOpen.next).not.toHaveBeenCalled();
      expect(lateOpen.res.status).toHaveBeenCalledWith(200);
      expect(await readState()).toEqual(afterWin);
      expect(await rowsFor(orderId)).toEqual(afterWinRows);
      expect(await noticeCount()).toBe(1);
      expect((await walletFor(fresh.shopId)).availableMinor).toBe(45000);
    } finally {
      construct.mockRestore();
      set.mockRestore();
      release.mockRestore();
    }
  });
});

describe("a partial refund on an order that is not marked refunded", () => {
  it("reverses the earning when the dispute route itself refunds a delivered order", async () => {
    // The route, not the writer: this case fails if the sync in
    // resolveDeliveryDispute is removed, which is the one thing the unit case with
    // a stubbed writer cannot prove.
    const fresh = await makeShop();
    const orderId = await makeOrder({
      shopId: fresh.shopId,
      deliveredAt: "2026-11-25T10:00:00Z",
      paymentMethod: "Card",
    });
    await setOrder(orderId, {
      paymentIntentId: "pi_dispute",
      fundsHeldBy: "platform",
      deliveryDisputedAt: new Date(),
      status: "Paid",
      deliveryStatus: "Delivered",
    });
    await syncSellerLedgerForOrder(orderId);
    expect((await rowsFor(orderId)).filter((row) => row.entryType === "sale_earning")).toHaveLength(1);

    const { resolveDeliveryDispute } = require("../../apps/order-service/src/controllers/order/orders");
    const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
    const next = jest.fn();
    await resolveDeliveryDispute(
      { params: { orderId }, body: { resolution: "cancel-refund" }, user: { id: ADMIN_ID } } as any,
      res,
      next,
    );
    expect(next).not.toHaveBeenCalled();

    const rows = await rowsFor(orderId);
    const reversals = rows.filter((row) => row.entryType === "sale_reversal");
    expect(reversals).toHaveLength(1);
    expect(reversals[0].amountMinor).toBe(45000);
    expect(reversals[0].idempotencyKey).toBe(`order:${orderId}:reversal:delivery-dispute`);

    const balance = walletBalanceOf(await readShopLedger(fresh.shopId), {
      now: new Date("2026-12-20T00:00:00Z"),
      heldMinor: 0,
      pendingRequestMinor: 0, refundReservedMinor: 0 /* stated zero: this fixture has no reserved refund */ });
    expect(balance.grossEarnedMinor).toBe(0);
    expect(balance.reversedMinor).toBe(45000);
  });

  it("keeps the refund reservation when Mongo refuses the delivery-dispute reversal", async () => {
    const fresh = await makeShop();
    const orderId = await makeOrder({ shopId: fresh.shopId });
    await setOrder(orderId, {
      paymentIntentId: "pi_dispute_atomic",
      deliveryDisputedAt: new Date(),
    });
    await syncSellerLedgerForOrder(orderId);

    // Refuse this one ledger insert at the real database, without changing the
    // provider answer or any other ledger write.
    const validator = await prisma.$runCommandRaw({
      collMod: "ledger_entries",
      validator: { idempotencyKey: { $ne: `order:${orderId}:reversal:delivery-dispute` } },
      validationLevel: "strict",
      validationAction: "error",
    });
    expect(validator.ok).toBe(1);
    const provider = require("../../apps/order-service/src/utils/processRefund");
    const beforeCalls = provider.processRefund.mock.calls.length;
    const { resolveDeliveryDispute } = require("../../apps/order-service/src/controllers/order/orders");
    const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
    const next = jest.fn();
    try {
      await resolveDeliveryDispute(
        { params: { orderId }, body: { resolution: "cancel-refund" }, user: { id: ADMIN_ID } },
        res,
        next,
      );
    } finally {
      await prisma.$runCommandRaw({ collMod: "ledger_entries", validator: {} });
    }

    expect(provider.processRefund.mock.calls.length - beforeCalls).toBe(1);
    expect(next).not.toHaveBeenCalled();
    expect(await prisma.orders.findUnique({ where: { id: orderId } })).toMatchObject({
      status: "Cancelled",
      refundStatus: "pending",
    });
    expect(res.json.mock.calls[0][0]).not.toHaveProperty("refundStatus");
    expect((await rowsFor(orderId)).filter((row) => row.entryType === "sale_reversal")).toHaveLength(0);
    const { reservedRefundHoldMinorForShop } = require("../../apps/order-service/src/utils/seller-ledger-write");
    const refundReservedMinor = await reservedRefundHoldMinorForShop(fresh.shopId);
    expect(refundReservedMinor).toBe(45000);
    expect(walletBalanceOf(await readShopLedger(fresh.shopId), {
      now: new Date("2026-12-20T00:00:00Z"),
      refundReservedMinor,
      heldMinor: 0 /* stated zero: this fixture has no hold */,
      pendingRequestMinor: 0 /* stated zero: this fixture has no pending request */,
    }).availableMinor).toBe(0);
  });

  it("keeps the reservation when the reversal writer returns a dropped movement", async () => {
    const fresh = await makeShop();
    const orderId = await makeOrder({ shopId: fresh.shopId });
    await setOrder(orderId, {
      paymentIntentId: `pi_${orderId}`,
      deliveryDisputedAt: new Date(),
    });
    await syncSellerLedgerForOrder(orderId);

    // Model a retry whose ledger key already covered only the first EGP 100 of
    // the seller's earning. The full refund still needs the other EGP 350.
    const movementKey = `order:${orderId}:reversal:delivery-dispute`;
    await prisma.ledger_entries.create({ data: {
      orderId, shopId: fresh.shopId, account: "seller", entryType: "sale_reversal",
      direction: "debit", amountMinor: 10000, idempotencyKey: movementKey,
    } });
    // The writer normally gets this outcome from a duplicate insert and retries
    // its read. Mongo aborts a transaction on a real duplicate. Intercept only
    // that insert on the actual transaction client so the writer can return its
    // non-throwing refusal; all reads, the refusal and the rollback are real.
    const writer = require("../../apps/order-service/src/utils/seller-ledger-write");
    const dropped = jest.spyOn(writer, "syncSellerLedgerInTransaction");
    const transaction = prisma.$transaction.bind(prisma);
    const transact = jest.spyOn(prisma, "$transaction").mockImplementation((fn: any, options: any) =>
      transaction((tx: any) => fn(new Proxy(tx, {
        get(target, key) {
          if (key !== "ledger_entries") return Reflect.get(target, key);
          const ledger = target.ledger_entries;
          return new Proxy(ledger, { get(model, method) {
            if (method !== "create") return Reflect.get(model, method);
            return async (args: any) => {
              if (args.data.idempotencyKey === movementKey) {
                throw Object.assign(new Error("key already written"), { code: "P2002" });
              }
              return model.create(args);
            };
          } });
        },
      })), options),
    );
    const { resolveDeliveryDispute } = require("../../apps/order-service/src/controllers/order/orders");
    const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
    const next = jest.fn();
    try {
      await resolveDeliveryDispute(
        { params: { orderId }, body: { resolution: "cancel-refund" }, user: { id: ADMIN_ID } },
        res, next,
      );
      expect(dropped).toHaveBeenCalledTimes(1);
      await expect(dropped.mock.results[0].value).resolves.toMatchObject({
        dropped: expect.stringContaining("35000"),
        refusals: [expect.objectContaining({ reason: "reversal-unwritable", amountMinor: 35000 })],
      });
    } finally {
      transact.mockRestore();
      dropped.mockRestore();
    }

    expect(next).not.toHaveBeenCalled();
    expect(await prisma.orders.findUnique({ where: { id: orderId } })).toMatchObject({
      status: "Cancelled", refundStatus: "pending",
    });
    expect(res.json.mock.calls[0][0]).not.toHaveProperty("refundStatus");
    expect(await prisma.ledger_refusals.count({ where: { orderId, reason: "reversal-unwritable" } })).toBe(0);
    expect((await rowsFor(orderId)).filter((row) => row.entryType === "sale_reversal")).toEqual([
      expect.objectContaining({ amountMinor: 10000, idempotencyKey: movementKey }),
    ]);
    expect(await writer.reservedRefundHoldMinorForShop(fresh.shopId)).toBe(35000);
  });

  it("reverses the earning of a delivered order refunded through the dispute route, once", async () => {
    // What the delivery-dispute route does to a delivered order: it writes
    // refundStatus "refunded" and refundedMinor as the total, then hands the order
    // to this writer under the route's own event id. Two things have to hold, and
    // the second is the one a repeat gets wrong: the reversal exists, and a second
    // sync under the same id answers already-settled instead of writing a second
    // row. A reversal applied twice would make the balance low, and nobody looks
    // for that direction.
    const fresh = await makeShop();
    const orderId = await makeOrder({ shopId: fresh.shopId, deliveredAt: "2026-11-25T10:00:00Z" });
    await syncSellerLedgerForOrder(orderId);
    await setOrder(orderId, { refundStatus: "refunded", refundedMinor: 50000 });

    await syncSellerLedgerForOrder(orderId, { refundEventId: "delivery-dispute" });
    await syncSellerLedgerForOrder(orderId, { refundEventId: "delivery-dispute" });

    const rows = await rowsFor(orderId);
    const reversals = rows.filter((row) => row.entryType === "sale_reversal");
    expect(reversals).toHaveLength(1);
    expect(reversals[0].amountMinor).toBe(45000);
    // The key is the order and the reversal kind, and it is not the earning row's
    // key nor the hand-refund marker's: a key that collides with the earning would
    // be read as the earning already written, which is how a movement disappears.
    expect(reversals[0].idempotencyKey).toBe(`order:${orderId}:reversal:delivery-dispute`);
    expect(rows.map((row) => row.idempotencyKey)).toContain(`order:${orderId}:earning`);
    expect(new Set(rows.map((row) => row.idempotencyKey)).size).toBe(rows.length);
    expect(reversals[0].idempotencyKey).not.toBe(`order:${orderId}:earning`);

    const balance = walletBalanceOf(await readShopLedger(fresh.shopId), {
      now: new Date("2026-12-20T00:00:00Z"),
      heldMinor: 0,
      pendingRequestMinor: 0, refundReservedMinor: 0 /* stated zero: this fixture has no reserved refund */ });
    expect(balance.grossEarnedMinor).toBe(0);
    expect(balance.reversedMinor).toBe(45000);
  });

  it("reverses the earning when the refund job settles a dispute-cancelled order", async () => {
    // The recovery path. A delivered order refunded through the dispute route while
    // the provider's refund is still moving is left Cancelled with refundStatus
    // "pending", which is exactly what the job selects; the route's own sync did
    // not run, because nothing had settled yet. The job settles it later, and
    // without its sync the seller keeps an earning the buyer already has back.
    const fresh = await makeShop();
    const orderId = await makeOrder({
      shopId: fresh.shopId,
      deliveredAt: "2026-11-25T10:00:00Z",
      paymentMethod: "Card",
    });
    await setOrder(orderId, { paymentIntentId: "pi_job", fundsHeldBy: "platform" });
    await syncSellerLedgerForOrder(orderId);
    await setOrder(orderId, {
      status: "Cancelled",
      deliveryStatus: "Cancelled",
      refundStatus: "pending",
    });

    const { settlePendingRefund } = require("../../apps/order-service/src/utils/settle-pending-refund");
    const logger = { info: jest.fn(), error: jest.fn(), warning: jest.fn() };
    const result = await settlePendingRefund(
      { id: orderId, paymentMethod: "Card", paymentIntentId: "pi_job", total: 500 },
      {
        prisma,
        refundAlreadyIssued: async () => "issued",
        refundStateAtProvider: async () => ({ state: "succeeded", refundIds: [] }),
        processRefund: async () => ({ refunded: true, message: "ok" }),
        logger,
      } as any,
    );

    expect(result.state).toBe("refunded");
    const reversals = (await rowsFor(orderId)).filter((row) => row.entryType === "sale_reversal");
    expect(reversals).toHaveLength(1);
    expect(reversals[0].amountMinor).toBe(45000);
    expect(reversals[0].idempotencyKey).toBe(`order:${orderId}:reversal:reconciled`);

    const balance = walletBalanceOf(await readShopLedger(fresh.shopId), {
      now: new Date("2026-12-20T00:00:00Z"),
      heldMinor: 0,
      pendingRequestMinor: 0, refundReservedMinor: 0 /* stated zero: this fixture has no reserved refund */ });
    expect(balance.grossEarnedMinor).toBe(0);
  });

  it("reverses the earning when the job issues the refund itself and it settles", async () => {
    // The arm the other case cannot reach. The dispute route writes
    // refundStatus "pending" at claim time, before it asks the provider for
    // anything, so an order whose refund attempt never got issued sits at
    // Cancelled/pending with no refund at the provider. The job issues it, and when
    // the provider says it settled, this is the write that takes the earning back.
    const fresh = await makeShop();
    const orderId = await makeOrder({
      shopId: fresh.shopId,
      deliveredAt: "2026-11-25T10:00:00Z",
      paymentMethod: "Card",
    });
    await setOrder(orderId, { paymentIntentId: "pi_issued", fundsHeldBy: "platform" });
    await syncSellerLedgerForOrder(orderId);
    await setOrder(orderId, {
      status: "Cancelled",
      deliveryStatus: "Cancelled",
      refundStatus: "pending",
      // The delivery-dispute claim records its cap, source and settled base together.
      // This order cost 500.00 and has no earlier commitment or settlement.
      refundOwedMinor: 50000,
      refundOwedSource: "cap",
      refundSettledBaseMinor: 0,
    });

    const { settlePendingRefund } = require("../../apps/order-service/src/utils/settle-pending-refund");
    const logger = { info: jest.fn(), error: jest.fn(), warning: jest.fn() };
    // The job hands settlePendingRefund the order document it selected, so the case
    // hands it the real one too: the not-issued arm reads updatedAt to decide whether
    // this is still a provider problem or a person's.
    const orderDoc = await prisma.orders.findUnique({ where: { id: orderId } });
    const result = await settlePendingRefund(
      orderDoc,
      {
        prisma,
        refundAlreadyIssued: async () => "not-issued",
        refundStateAtProvider: async () => ({ state: "none", refundIds: [] }),
        processRefund: async () => ({ refunded: true, message: "ok" }),
        logger,
      } as any,
    );

    expect(result.state).toBe("refunded");
    const reversals = (await rowsFor(orderId)).filter((row) => row.entryType === "sale_reversal");
    expect(reversals).toHaveLength(1);
    expect(reversals[0].idempotencyKey).toBe(`order:${orderId}:reversal:reconciled`);
    // A card order earns the total less the platform fee, so the earning this takes
    // back is 45000, not the 50000 the buyer paid.
    expect(reversals[0].amountMinor).toBe(45000);
    const balance = walletBalanceOf(await readShopLedger(fresh.shopId), {
      now: new Date("2026-12-20T00:00:00Z"),
      heldMinor: 0,
      pendingRequestMinor: 0, refundReservedMinor: 0 /* stated zero: this fixture has no reserved refund */ });
    expect(balance.grossEarnedMinor).toBe(0);
  });

  it("writes no reversal for a manual refund the provider never sent", async () => {
    // "manual" means the provider answered that it has no refund for this order.
    // No money went back, so no money may come out of the wallet. This holds only
    // because the writer's gate asks for the status to be exactly "refunded"; the
    // day that widens to read refundedMinor instead, this case fails first.
    const fresh = await makeShop();
    const orderId = await makeOrder({ shopId: fresh.shopId, deliveredAt: "2026-11-25T10:00:00Z" });
    await syncSellerLedgerForOrder(orderId);
    await setOrder(orderId, { refundStatus: "manual", refundedMinor: 50000 });

    await syncSellerLedgerForOrder(orderId, { refundEventId: "delivery-dispute" });

    expect((await rowsFor(orderId)).filter((row) => row.entryType === "sale_reversal")).toHaveLength(0);
    const balance = walletBalanceOf(await readShopLedger(fresh.shopId), {
      now: new Date("2026-12-20T00:00:00Z"),
      heldMinor: 0,
      pendingRequestMinor: 0, refundReservedMinor: 0 /* stated zero: this fixture has no reserved refund */ });
    expect(balance.grossEarnedMinor).toBe(45000);
  });

  it("writes no earning and no reversal for an order cancelled before delivery", async () => {
    // The negative guarantee: the cancel route only reaches orders that never
    // delivered, so there is nothing to earn and nothing to take back.
    const fresh = await makeShop();
    const orderId = await makeOrder({ shopId: fresh.shopId, status: "Cancelled", deliveryStatus: "Cancelled" });
    await setOrder(orderId, { refundStatus: "refunded", refundedMinor: 50000 });

    await syncSellerLedgerForOrder(orderId, { refundEventId: "delivery-dispute" });

    expect(await rowsFor(orderId)).toHaveLength(0);
  });

  it("never turns a change in what the order is worth into a reversal", async () => {
    // The gate has to be observable, or it is a comment. A settled refund is one
    // way the money owed can open up; an order edited down after the seller was
    // credited is another, and nobody paid the buyer anything back for it. The
    // reversal is gated on a refund, not on the arithmetic disagreeing.
    const fresh = await makeShop();
    const orderId = await makeOrder({ shopId: fresh.shopId, deliveredAt: "2026-11-25T10:00:00Z" });
    await syncSellerLedgerForOrder(orderId);
    await setOrder(orderId, { total: 400 });
    await syncSellerLedgerForOrder(orderId, { refundEventId: "re_edit" });
    expect((await rowsFor(orderId)).filter((row) => row.entryType === "sale_reversal")).toHaveLength(0);
  });

  it("reverses the money the buyer got back, and only when the caller saw it settle", async () => {
    // The reviewer's measurement, turned into a case: a partial refund leaves the
    // order's status untouched, so a reversal gated on refundStatus === "refunded"
    // never fired and the wallet counted the whole earning while the buyer had part
    // of it back.
    const fresh = await makeShop();
    const orderId = await makeOrder({ shopId: fresh.shopId, deliveredAt: "2026-11-25T10:00:00Z" });
    await syncSellerLedgerForOrder(orderId);

    // The same order, twice: first as a reservation nobody has confirmed, then as
    // money the caller watched move.
    await setOrder(orderId, { refundedMinor: 10000 });
    await syncSellerLedgerForOrder(orderId, { refundEventId: "re_reserved" });
    expect((await rowsFor(orderId)).filter((row) => row.entryType === "sale_reversal")).toHaveLength(0);

    await syncSellerLedgerForOrder(orderId, { refundEventId: "re_partial", refundSettled: true });
    const reversals = (await rowsFor(orderId)).filter((row) => row.entryType === "sale_reversal");
    expect(reversals).toHaveLength(1);
    expect(reversals[0].amountMinor).toBe(9000);
    expect(reversals[0].idempotencyKey).toBe(`order:${orderId}:reversal:re_partial`);

    // And the balance follows: the order is worth 400.00 kept, less its fee share.
    const balance = walletBalanceOf(await readShopLedger(fresh.shopId), {
      now: new Date("2026-12-20T00:00:00Z"),
      heldMinor: 0,
      pendingRequestMinor: 0, refundReservedMinor: 0 /* stated zero: this fixture has no reserved refund */ });
    expect(balance.grossEarnedMinor).toBe(36000);
    expect(balance.reversedMinor).toBe(9000);
  });
});

describe("a cash refund settled through a case", () => {
  it("takes the earning back when the settlement clears the order", async () => {
    // The COD case settlement. A cash order earns at the courier's remittance, so an
    // order that earned and was then settled through a case keeps its earning unless
    // the settlement syncs: the platform's debit is written, the order is cleared with
    // refundStatus "refunded" and the wallet still holds the money. A COD order pays
    // no platform fee, so the earning is the whole 50000.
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
    const earned = (await rowsFor(orderId)).filter((row) => row.entryType === "sale_earning");
    expect(earned).toHaveLength(1);
    expect(earned[0].amountMinor).toBe(50000);

    // What the case recorded before the payout: the amount reserved on the order and
    // the case left manual_pending for an admin to settle.
    const hex = () => require("crypto").randomBytes(12).toString("hex");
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
        decisionAmountMinor: 50000,
        openedAt: new Date("2026-12-01T09:00:00Z"),
        // The row the decision route writes: decided, with the order's settle marker at
        // that instant recorded beside the cap. A case without either is the legacy shape
        // the hand-payout route refuses to price (row 1300, tested below), and this spec
        // is about the wallet, not about pricing.
        decidedAt: new Date("2026-12-01T09:30:00Z"),
      } as any,
    });
    await setOrder(orderId, {
      refundStatus: "manual_pending",
      refundedMinor: 50000,
      refundSettledBaseMinor: 0,
    });

    const { settleManualRefund } = require("../../apps/order-service/src/utils/case-decision");
    const settled = await settleManualRefund({ caseId, adminId: "admin_1", reference: "VC-1" });
    expect(settled.ok).toBe(true);

    const reversals = (await rowsFor(orderId)).filter((row) => row.entryType === "sale_reversal");
    expect(reversals).toHaveLength(1);
    expect(reversals[0].amountMinor).toBe(50000);
    // The reversal is keyed on the payment, not only on the decision: the reference is what
    // tells a second instalment on the same case from a replay of this one.
    expect(reversals[0].idempotencyKey).toBe(`order:${orderId}:reversal:case-settled:${caseId}:0:VC-1`);
    const balance = walletBalanceOf(await readShopLedger(fresh.shopId), {
      now: new Date("2026-12-20T00:00:00Z"),
      heldMinor: 0,
      pendingRequestMinor: 0, refundReservedMinor: 0 /* stated zero: this fixture has no reserved refund */ });
    expect(balance.grossEarnedMinor).toBe(0);

    // A repeat of the same call is refused and writes nothing more.
    const again = await settleManualRefund({ caseId, adminId: "admin_1", reference: "VC-1" });
    expect(again.ok).toBe(false);
    const after = (await rowsFor(orderId)).filter((row) => row.entryType === "sale_reversal");
    expect(after).toHaveLength(1);
  });

  it("takes both earnings back when a second case on the same order is settled by hand", async () => {
    // Row 1790. The shop-side reversal used to be written under the constant "case-settled",
    // and that key is per order. The second hand-settled refund on an order built the first
    // one's key with a non-zero amount still owed, the writer answered "already", its retry
    // re-read the rows, computed the same amount again and hit the same key, and after three
    // attempts the movement was recorded as a reversal-unwritable refusal and dropped: the
    // buyer was paid, the platform's cod_settlement row was written, and the shop kept money
    // it no longer had.
    //
    // Two cases on one order is the shape a generation alone cannot tell apart, because both
    // are on generation 0 and only the case id differs. A reopened case is the other shape,
    // and the generation moves for that one.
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
    const earned = (await rowsFor(orderId)).filter((row) => row.entryType === "sale_earning");
    expect(earned).toHaveLength(1);
    expect(earned[0].amountMinor).toBe(50000);

    const hex = () => require("crypto").randomBytes(12).toString("hex");
    const firstCase = hex();
    await prisma.order_cases.create({
      data: {
        id: firstCase,
        orderId,
        helpRequestId: hex(),
        userId: hex(),
        shopId: fresh.shopId,
        type: "not_received",
        status: "decided",
        decisionOutcome: "full_refund",
        refundStatus: "manual_pending",
        decisionAmountMinor: 20000,
        openedAt: new Date("2026-12-01T09:00:00Z"),
        decidedAt: new Date("2026-12-01T09:30:00Z"),
      } as any,
    });
    await setOrder(orderId, {
      refundStatus: "manual_pending",
      refundedMinor: 20000,
      refundSettledBaseMinor: 0,
    });

    const { settleManualRefund } = require("../../apps/order-service/src/utils/case-decision");
    const first = await settleManualRefund({ caseId: firstCase, adminId: "admin_1", reference: "VC-1" });
    expect(first.ok).toBe(true);

    // The second case on the same order: opened after the first closed, decided at what the
    // order had left, and priced against the money that had already settled when it was
    // decided. The reservation is the order's running total, so the cap it holds is both
    // refunds' worth and the payout is only this decision's.
    const secondCase = hex();
    await prisma.order_cases.create({
      data: {
        id: secondCase,
        orderId,
        helpRequestId: hex(),
        userId: hex(),
        shopId: fresh.shopId,
        type: "not_received",
        status: "decided",
        decisionOutcome: "full_refund",
        refundStatus: "manual_pending",
        decisionAmountMinor: 10000,
        openedAt: new Date("2026-12-02T09:00:00Z"),
        decidedAt: new Date("2026-12-02T09:30:00Z"),
      } as any,
    });
    await setOrder(orderId, {
      refundStatus: "manual_pending",
      refundedMinor: 30000,
      refundSettledBaseMinor: 20000,
    });

    const second = await settleManualRefund({ caseId: secondCase, adminId: "admin_1", reference: "VC-2" });
    expect(second.ok).toBe(true);

    // The whole row set this order's ledger holds, on both accounts, not a total of one
    // entry type. A debit written under another type fails here on its TYPE, which is the
    // failure a sum over a filtered set cannot see, and there is no arithmetic in the
    // assertion for a wrong figure to hide in. Five rows and no more: the shop's earning,
    // the two reversals this case is about, and the platform's cod_settlement row for each
    // settlement - the money that went out and the money taken back, in one list.
    const rows = await rowsFor(orderId);
    expect(rows.map((row) => [row.entryType, row.direction, row.amountMinor]).sort()).toEqual(
      [
        ["sale_earning", "credit", 50000],
        ["sale_reversal", "debit", 10000],
        ["sale_reversal", "debit", 20000],
        ["cod_settlement", "debit", 10000],
        ["cod_settlement", "debit", 20000],
      ].sort(),
    );
    // And each row is the one its own decision is identifiable by.
    expect(
      rows
        .filter((row) => row.entryType === "sale_reversal")
        .map((row) => row.idempotencyKey)
        .sort(),
    ).toEqual(
      [
        `order:${orderId}:reversal:case-settled:${firstCase}:0:VC-1`,
        `order:${orderId}:reversal:case-settled:${secondCase}:0:VC-2`,
      ].sort(),
    );
    const refusals = await prisma.ledger_refusals.findMany({ where: { orderId } });
    expect(refusals).toHaveLength(0);
    expect((await walletFor(fresh.shopId)).grossEarnedMinor).toBe(20000);
  });

  it("refuses a case written before the base existed, and writes nothing", async () => {
    // Row 1300. A hand-payout case with no decidedAt and an order with no recorded base
    // cannot be priced: the settle route cannot tell what the order had already returned
    // when the decision was made, and naming a figure anyway is the overpayment the row
    // stops. The refusal is pinned here so a fixture cannot step around it.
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
    const hex = () => require("crypto").randomBytes(12).toString("hex");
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
        decisionAmountMinor: 50000,
        openedAt: new Date("2026-12-01T09:00:00Z"),
      } as any,
    });
    await setOrder(orderId, { refundStatus: "manual_pending", refundedMinor: 50000 });

    const { settleManualRefund } = require("../../apps/order-service/src/utils/case-decision");
    const refused = await settleManualRefund({ caseId, adminId: "admin_1", reference: "VC-1" });
    expect(refused.ok).toBe(false);
    expect(refused.reason).toBe("settled_after_decision_unpriced");

    // Nothing was written: no reversal, the case still waits, the order is still pending.
    expect((await rowsFor(orderId)).filter((row) => row.entryType === "sale_reversal")).toHaveLength(0);
    const caseRow = await prisma.order_cases.findUnique({ where: { id: caseId } });
    expect(caseRow?.refundStatus).toBe("manual_pending");
    const orderRow = await prisma.orders.findUnique({ where: { id: orderId } });
    expect(orderRow?.refundStatus).toBe("manual_pending");
  });
});

describe("a hold that is released", () => {
  it("releases the hold when the case releases it, rather than holding it for the life of the order", async () => {
    // The release writes fundsFrozenAt: null (case-decision.ts), and Prisma's
    // isSet: true matches an explicitly-null field. Measured on a real mongod: a doc
    // with the field absent is matched by isSet: false and not by isSet: true, and a
    // doc holding explicit null is matched by isSet: true. So a released case kept its
    // earning in heldMinor forever, and the wallet told the seller a case was holding
    // money that nothing was holding.
    const fresh = await makeShop();
    const orderId = await makeOrder({
      shopId: fresh.shopId,
      deliveredAt: "2026-11-18T10:00:00Z",
      total: 500,
      platformFeeMinor: 5000,
    });
    await setOrder(orderId, { paymentIntentId: "pi_hold", fundsHeldBy: "platform" });
    await syncSellerLedgerForOrder(orderId);
    const { heldMinorForShop } = require("../../apps/order-service/src/utils/seller-ledger-write");
    expect(await heldMinorForShop(fresh.shopId)).toBe(0);

    await setOrder(orderId, { fundsFrozenAt: new Date("2026-11-20T10:00:00Z") });
    expect(await heldMinorForShop(fresh.shopId)).toBe(45000);

    await setOrder(orderId, { fundsFrozenAt: null });
    expect(await heldMinorForShop(fresh.shopId)).toBe(0);
  });
});

describe("a case on money the ladder has not released yet", () => {
  // The hold is a field on the order and the figure is computed when the wallet is read, so the
  // protection does not depend on the credit's date: an immature credit is in neither the available
  // balance nor the hold, and the moment it matures the same read that offers it also holds it.
  // These are the three states a seller's money can be in on the day a case opens, pinned together
  // because a gap between them is invisible until a seller tries to withdraw into it.
  const DAY = 24 * 60 * 60 * 1000;
  const daysAgo = (days: number) => new Date(Date.now() - days * DAY);

  it("holds nothing and offers nothing while the credit is still inside its wait", async () => {
    const fresh = await makeShop();
    const orderId = await makeOrder({
      shopId: fresh.shopId,
      // Sold two days ago, delivered yesterday: the sale clock has twelve days left on the new
      // rung and the delivery floor has two, so the credit is dated in the future either way.
      createdAt: daysAgo(2).toISOString(),
      deliveredAt: daysAgo(1).toISOString(),
    });
    await syncSellerLedgerForOrder(orderId);
    await setOrder(orderId, { fundsFrozenAt: new Date(Date.now() - 3600_000), openCaseId: hexId() });

    const rows = await rowsFor(orderId);
    expect(rows).toHaveLength(1);
    expect(new Date(rows[0].availableAt).getTime()).toBeGreaterThan(Date.now());

    const balance = walletBalanceOf(await readShopLedger(fresh.shopId), {
      now: new Date(),
      heldMinor: await heldMinorForShop(fresh.shopId),
      pendingRequestMinor: 0,
      refundReservedMinor: 0,
    });
    // Nothing to withdraw, and nothing held: the money is not the seller's yet, so a hold would be
    // holding money the wallet does not count.
    expect(balance.availableMinor).toBe(0);
    expect(balance.heldMinor).toBe(0);
    expect(balance.pendingReleaseMinor).toBe(45000);
  });

  it("holds it the moment it matures under the freeze, with the freeze not re-applied", async () => {
    const fresh = await makeShop();
    const orderId = await makeOrder({
      shopId: fresh.shopId,
      createdAt: daysAgo(2).toISOString(),
      deliveredAt: daysAgo(1).toISOString(),
    });
    await syncSellerLedgerForOrder(orderId);
    await setOrder(orderId, { fundsFrozenAt: new Date(Date.now() - 3600_000), openCaseId: hexId() });
    expect(await heldMinorForShop(fresh.shopId)).toBe(0);

    // The clock passing, with nothing else happening: the row keeps the date the writer gave it,
    // and only that date moves. A hold that needed the freeze to be written again would show 0 here
    // and the money would be withdrawable from the instant the credit matured.
    await prisma.ledger_entries.updateMany({ where: { orderId }, data: { availableAt: daysAgo(1) } });

    const balance = walletBalanceOf(await readShopLedger(fresh.shopId), {
      now: new Date(),
      heldMinor: await heldMinorForShop(fresh.shopId),
      pendingRequestMinor: 0,
      refundReservedMinor: 0,
    });
    expect(balance.availableMinor).toBe(0);
    expect(balance.heldMinor).toBe(45000);
    expect(balance.pendingReleaseMinor).toBe(0);
  });

  it("takes money that had already matured out of what can be withdrawn, in the same read", async () => {
    const fresh = await makeShop();
    const orderId = await makeOrder({
      shopId: fresh.shopId,
      // Sold and delivered long enough ago that the credit has matured before the case opened.
      createdAt: daysAgo(20).toISOString(),
      deliveredAt: daysAgo(19).toISOString(),
    });
    await syncSellerLedgerForOrder(orderId);

    const read = async () =>
      walletBalanceOf(await readShopLedger(fresh.shopId), {
        now: new Date(),
        heldMinor: await heldMinorForShop(fresh.shopId),
        pendingRequestMinor: 0,
        refundReservedMinor: 0,
      });

    const before = await read();
    expect(before.availableMinor).toBe(45000);
    expect(before.heldMinor).toBe(0);

    await setOrder(orderId, { fundsFrozenAt: new Date(Date.now() - 3600_000), openCaseId: hexId() });

    const after = await read();
    // The hold takes exactly what the withdrawal would have taken, in the read that would have
    // offered it - so there is no instant between the freeze and the hold in which a seller can ask
    // for money a case has frozen.
    expect(after.availableMinor).toBe(0);
    expect(after.heldMinor).toBe(45000);
  });
});

describe("a manual refund through the dispute route", () => {
  it("writes no reversal when the provider has no refund to give", async () => {
    // The route's own path, not the writer's: resolveDeliveryDispute records what the
    // provider answered, and "manual" means no money went back. The order carries
    // refundedMinor at the full total anyway - that is the record of what the buyer is
    // owed - and the wallet must not read it as money that moved. Only the status
    // "refunded" reaches the sync, so the reservation is left alone here and the sweep's
    // reversal arm refuses it for the same reason.
    const fresh = await makeShop();
    const orderId = await makeOrder({
      shopId: fresh.shopId,
      deliveredAt: "2026-11-25T10:00:00Z",
      paymentMethod: "Card",
    });
    await setOrder(orderId, {
      paymentIntentId: "pi_manual",
      fundsHeldBy: "platform",
      deliveryDisputedAt: new Date(),
      status: "Paid",
      deliveryStatus: "Delivered",
    });
    await syncSellerLedgerForOrder(orderId);
    expect((await rowsFor(orderId)).filter((row) => row.entryType === "sale_earning")).toHaveLength(1);

    const processRefundModule = require("../../apps/order-service/src/utils/processRefund");
    processRefundModule.processRefund.mockImplementationOnce(async () => ({
      refunded: false,
      pending: false,
      manual: true,
      message: "the provider has no refund for this order",
    }));

    const { resolveDeliveryDispute } = require("../../apps/order-service/src/controllers/order/orders");
    const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
    const next = jest.fn();
    await resolveDeliveryDispute(
      { params: { orderId }, body: { resolution: "cancel-refund" }, user: { id: ADMIN_ID } } as any,
      res,
      next,
    );
    expect(next).not.toHaveBeenCalled();

    expect((await rowsFor(orderId)).filter((row) => row.entryType === "sale_reversal")).toHaveLength(0);
    const order: any = await prisma.orders.findUnique({
      where: { id: orderId },
      select: { refundStatus: true, refundedMinor: true },
    });
    expect(order.refundStatus).toBe("manual");
    expect(order.refundedMinor).toBe(50000);

    const balance = walletBalanceOf(await readShopLedger(fresh.shopId), {
      now: new Date("2026-12-20T00:00:00Z"),
      heldMinor: 0,
      pendingRequestMinor: 0, refundReservedMinor: 0 /* stated zero: this fixture has no reserved refund */ });
    expect(balance.grossEarnedMinor).toBe(45000);
  });
});

// ---------------------------------------------------------------------------
// The refund reservation hold (row 1042's availability term).
// ---------------------------------------------------------------------------

const { WITHDRAWALS_CLOSED_REASON } = require("@packages/utils/seller-payout-destinations");

const reservedHoldFor = (shop: string): Promise<number> =>
  require("../../apps/order-service/src/utils/seller-ledger-write").reservedRefundHoldMinorForShop(shop);

/** A destination the request route will accept, so a case can reach its balance check. */
const payoutMethodFor = async (fresh: { sellerId: string; shopId: string }) => {
  const id = hexId();
  const now = new Date();
  await insert("seller_payout_methods", {
    _id: { $oid: id },
    shopId: { $oid: fresh.shopId },
    sellerId: { $oid: fresh.sellerId },
    type: "vodafone",
    holderName: "Wallet Spec Seller",
    label: "Vodafone",
    identifierCiphertext: "ciphertext",
    identifierHash: `hash-${id}`,
    identifierLast4: "5678",
    verifiedStatus: "verified",
    payableAfter: { $date: new Date(now.getTime() - 60 * 60 * 1000).toISOString() },
    createdAt: { $date: now.toISOString() },
    updatedAt: { $date: now.toISOString() },
  });
  return id;
};

/**
 * The admin dashboard's withdrawals switch, written the way the dashboard writes it.
 *
 * It is a setting in `site_config` now rather than an environment variable, and this file reads it
 * through the real client: the point of these cases is what the endpoint answers from the row, so a
 * stubbed setting would be testing the stub. `null` restores "nobody has set it", which is the
 * closed default a fresh database has.
 */
const setWithdrawalsOpen = async (open: boolean | null) => {
  const existing = await prisma.site_config.findFirst({ select: { id: true } });
  if (existing) {
    await prisma.site_config.update({ where: { id: existing.id }, data: { withdrawalsOpen: open } });
    return;
  }
  await prisma.site_config.create({
    data: { categories: [], subCategories: {}, withdrawalsOpen: open },
  });
};

const readWallet = async (fresh: { sellerId: string; shopId: string }) => {
  const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
  await getSellerWallet({ seller: { id: fresh.sellerId } }, res, (error: any) => {
    throw error;
  });
  return { status: res.status.mock.calls[0]?.[0], wallet: res.json.mock.calls[0]?.[0]?.wallet };
};

const askToWithdraw = async (
  fresh: { sellerId: string; shopId: string },
  amountMinor: number,
  methodId: string,
) => {
  const { requestWithdrawal } = require("../../apps/order-service/src/controllers/order/withdrawals");
  const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
  const next = jest.fn();
  await requestWithdrawal(
    {
      seller: { id: fresh.sellerId },
      body: { methodId, amountMinor, idempotencyKey: `wd-${hexId().slice(0, 12)}` },
    },
    res,
    next,
  );
  return { status: res.status.mock.calls[0]?.[0], body: res.json.mock.calls[0]?.[0], next };
};

/** A delivered card order carrying a committed, unsettled refund of 200.00. */
const makeReservedRefundOrder = async (shop: string) =>
  makeOrder({
    shopId: shop,
    deliveredAt: "2026-11-25T10:00:00Z",
    deliveryConfirmedAt: "2026-11-25T10:00:00Z",
    paymentMethod: "Card",
    refundStatus: "pending",
    refundedMinor: 20000,
  });

describe("a refund that is committed but has not settled", () => {
  it("is held out of the available figure, so the request route offers only what is left", async () => {
    // The order earned 450.00 and it is available now (no release delay). The 200.00 refund
    // is a reservation: the buyer does not have it yet and no reversal row exists, so the
    // order still reads as worth its full amount to the seller. The share the reversal will
    // take when it settles is 180.00 - 450.00 less the 270.00 the seller keeps - and that is
    // the hold. Without it the route would offer the whole 450.00 and the settlement would
    // take 180.00 back out of money that may already have left.
    const fresh = await makeShop(0);
    const orderId = await makeReservedRefundOrder(fresh.shopId);
    await syncSellerLedgerForOrder(orderId);

    expect(await reservedHoldFor(fresh.shopId)).toBe(18000);

    const wallet = await readWallet(fresh);
    expect(wallet.wallet.availableMinor).toBe(27000);
    expect(wallet.wallet.refundReservedMinor).toBe(18000);

    const methodId = await payoutMethodFor(fresh);

    const tooMuch = await askToWithdraw(fresh, 27001, methodId);
    expect(tooMuch.status).toBe(409);
    expect(tooMuch.body.message).toBe("You can request up to 270.00 EGP right now.");

    // One minor unit lower passes the balance check and stops on the gate, which is a different
    // refusal: the figure offered is the held one, not zero. The switch is closed for this arm and
    // restored afterwards - it is the admin setting now and closed until somebody opens it, so a
    // case that asserts the closed refusal has to set it the way the dashboard does. What the arm is
    // for is the figure, not the gate: without this it would assert what the open route answers and
    // lose the fact that the route offers only what is left.
    const before =
      (await prisma.site_config.findFirst({ select: { withdrawalsOpen: true } }))?.withdrawalsOpen ??
      null;
    await setWithdrawalsOpen(false);
    try {
      const atTheFigure = await askToWithdraw(fresh, 27000, methodId);
      expect(atTheFigure.body.message).not.toBe("You can request up to 270.00 EGP right now.");
      expect(atTheFigure.body.message).toBe(WITHDRAWALS_CLOSED_REASON);
    } finally {
      await setWithdrawalsOpen(before);
    }
  }, 30000);

  it("leaves the available figure where it was when the refund settles, because the hold becomes the reversal", async () => {
    // The point of holding the reversal's own figure: when the refund settles, the hold
    // leaves the sum in the same read the reversal row joins it. A hold computed by a second
    // formula would leave the seller a few piastres better or worse off for the settlement,
    // and the case that would catch that is this one, on the figure rather than on the rows.
    const fresh = await makeShop(0);
    const orderId = await makeReservedRefundOrder(fresh.shopId);
    await syncSellerLedgerForOrder(orderId);

    const before = await readWallet(fresh);
    expect(before.wallet.availableMinor).toBe(27000);
    expect(before.wallet.refundReservedMinor).toBe(18000);

    await setOrder(orderId, { refundStatus: "refunded" });
    const settled = await syncSellerLedgerForOrder(orderId, { refundSettled: true });
    expect(settled.written).toEqual([`order:${orderId}:reversal:1`]);

    const after = await readWallet(fresh);
    expect(after.wallet.availableMinor).toBe(before.wallet.availableMinor);
    expect(after.wallet.refundReservedMinor).toBe(0);
    expect(after.wallet.reversedMinor).toBe(18000);
    expect(await reservedHoldFor(fresh.shopId)).toBe(0);
  }, 30000);

  it("reports the shortfall as owed rather than a negative available, and refuses a request at 0.00", async () => {
    // The shape that looks like a bug and is not: the seller withdrew the whole earning
    // before the refund was committed, so holding the reversal takes the available figure
    // below zero. The response says available 0.00 and owed 0.00 - the 180.00 is reserved,
    // not lost - and the request route refuses at "up to 0.00".
    const fresh = await makeShop(0);
    const orderId = await makeReservedRefundOrder(fresh.shopId);
    await syncSellerLedgerForOrder(orderId);
    const now = new Date();
    await insert("ledger_entries", {
      _id: { $oid: hexId() },
      orderId: { $oid: orderId },
      shopId: { $oid: fresh.shopId },
      account: "seller",
      entryType: "withdrawal_paid",
      direction: "debit",
      amountMinor: 45000,
      currency: "EGP",
      idempotencyKey: `withdrawal:${hexId()}`,
      availableAt: null,
      createdAt: { $date: now.toISOString() },
    });

    const wallet = await readWallet(fresh);
    expect(wallet.wallet.availableMinor).toBe(0);
    // The shortfall is the settled one: the reserved 18000 has not gone back to the buyer
    // yet, so nothing is owed on it and the amber sentence stays off. Put the reserved term
    // back out of owedMinor and this reads 18000.
    expect(wallet.wallet.owedMinor).toBe(0);
    expect(wallet.wallet.refundReservedMinor).toBe(18000);

    const methodId = await payoutMethodFor(fresh);
    // 1.00 EGP is the smallest payout on this channel, and that stops being the relevant bound the
    // moment the platform floor is higher: this request now stops at the floor, before the balance
    // check, and the sentence names the figure and where it came from.
    const belowFloor = await askToWithdraw(fresh, 100, methodId);
    expect(belowFloor.status).toBe(400);
    expect(belowFloor.body.message).toBe(
      "The smallest withdrawal is 100.00 EGP, the platform's default minimum. You asked for 1.00 EGP.",
    );

    // The balance path keeps its own case rather than losing it to the floor: above 100 EGP the
    // request reaches the ceiling, and the 409 and its sentence are what this half is here for.
    const aboveFloor = await askToWithdraw(fresh, 20000, methodId);
    expect(aboveFloor.status).toBe(409);
    expect(aboveFloor.body.message).toBe("You can request up to 0.00 EGP right now.");
  }, 30000);

  it("splits a shortfall into what is settled and what is only reserved", async () => {
    // The harder shape, and the one a single max(0, -available) slips back into unnoticed:
    // the shop is 70.00 under on settled money and 180.00 is reserved on top. The seller owes
    // 70.00 - the amber line claims only that - and the 180.00 is money still going back to a
    // buyer, which the grey line carries. Neither line presents the 250.00 as one shortfall.
    const fresh = await makeShop(0);
    const orderId = await makeReservedRefundOrder(fresh.shopId);
    await syncSellerLedgerForOrder(orderId);
    const now = new Date();
    // 450.00 earned, 520.00 already paid out: 70.00 short before the reservation is counted.
    await insert("ledger_entries", {
      _id: { $oid: hexId() },
      orderId: { $oid: orderId },
      shopId: { $oid: fresh.shopId },
      account: "seller",
      entryType: "withdrawal_paid",
      direction: "debit",
      amountMinor: 52000,
      currency: "EGP",
      idempotencyKey: `withdrawal:${hexId()}`,
      availableAt: null,
      createdAt: { $date: now.toISOString() },
    });

    const wallet = await readWallet(fresh);
    expect(wallet.wallet.availableMinor).toBe(0);
    expect(wallet.wallet.owedMinor).toBe(7000);
    expect(wallet.wallet.refundReservedMinor).toBe(18000);

    // The two figures the page prints are not one sum: 70.00 short, 180.00 reserved.
    expect(wallet.wallet.owedMinor + wallet.wallet.refundReservedMinor).toBe(25000);
    expect(wallet.wallet.owedMinor).not.toBe(25000);
  }, 30000);
});

describe("two decisions on one order", () => {
  // The lines this describe writes are the only `order_items` rows in this file, and a suite that
  // leaves them behind breaks another spec's cleanup: chargeback-decision-writes-sweep.spec.ts
  // clears `orders` before `order_items` exists in its list, and a leftover line makes that delete
  // fail on the relation. Measured in CI at 844f7ea3, where the flows job reds at
  // chargeback-decision-writes-sweep.spec.ts:205 with "would violate the required relation
  // 'order_itemsToorders'". So the rows this describe creates are removed here.
  const ordersWithLines: string[] = [];
  afterAll(async () => {
    if (!prisma || ordersWithLines.length === 0) return;
    await prisma.order_items.deleteMany({ where: { orderId: { in: ordersWithLines } } });
  });

  it("takes the pooled refund off the wallet once, and never reserves money that already went back", async () => {
    // Row: two decided cases on one order. The pool is the order, not the case: refundedMinor is
    // one running total both decisions add into, and the reservation and the reversal are both
    // sized from it. So the figure the withdrawal is capped by is short by BOTH decisions, and a
    // case that only proves "short by the reserved total" would pass if the pool happened to
    // equal one of them - which is why the two decisions here are different sizes and neither
    // sum equals the pool.
    //
    // Driven through the decision route, not through a constructed decision: a fixture can carry
    // a shape no door produces, and that is how a cut stays green while the product refuses.
    // What is constructed is the case rows themselves - the case-opening door is not this case's
    // subject - and the order's lines, because a partial refund has to name the lines it gives
    // back.
    const fresh = await makeShop();
    const orderId = await makeOrder({
      shopId: fresh.shopId,
      total: 300,
      platformFeeMinor: 3000,
      paymentMethod: "Card",
      deliveredAt: "2026-11-18T10:00:00Z",
    });
    await setOrder(orderId, { paymentIntentId: "pi_two_decisions", fundsHeldBy: "platform" });

    const hex = () => require("crypto").randomBytes(12).toString("hex");
    const productId = hex();
    const lineOne = hex();
    const lineTwo = hex();
    await prisma.order_items.create({ data: { id: lineOne, orderId, productId, quantity: 1, price: 150 } as any });
    await prisma.order_items.create({ data: { id: lineTwo, orderId, productId, quantity: 1, price: 150 } as any });
    ordersWithLines.push(orderId);

    await syncSellerLedgerForOrder(orderId);
    // 300.00 paid, 30.00 fee: the seller's earning is 270.00 and it has matured (delivered 18 Nov,
    // read at 08 Dec).
    expect((await rowsFor(orderId)).filter((row) => row.entryType === "sale_earning").map((row) => row.amountMinor)).toEqual([27000]);

    const openCase = async () => {
      const id = hex();
      await prisma.order_cases.create({
        data: {
          id,
          orderId,
          helpRequestId: hex(),
          userId: hex(),
          shopId: fresh.shopId,
          type: "not_received",
          status: "open",
          openedAt: new Date("2026-12-01T09:00:00Z"),
        } as any,
      });
      return id;
    };
    const firstCase = await openCase();
    const secondCase = await openCase();

    const cases = require("../../apps/order-service/src/controllers/order/cases");
    const decide = async (caseId: string, amountMinor: number, lineId: string) => {
      const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
      const next = jest.fn();
      await cases.decide(
        { params: { id: caseId }, body: { outcome: "partial_refund", amountMinor, lineIds: [lineId] }, user: { id: ADMIN_ID } } as any,
        res,
        next,
      );
      // A refusal is a failed decision, not a thrown error: the route answers it, so a case that
      // only checked the status would not say why. The message is carried into the failure.
      expect(next).not.toHaveBeenCalled();
      return res;
    };

    // What the wallet is short by, from the same three inputs the withdrawal route reads: the
    // held figure, the pending requests, and the reservation. The reservation is the real
    // function, not a stated zero.
    const { reservedRefundHoldMinorForShop } = require("../../apps/order-service/src/utils/seller-ledger-write");
    const walletNow = async () => {
      const reservedMinor = await reservedRefundHoldMinorForShop(fresh.shopId);
      const balance = walletBalanceOf(await readShopLedger(fresh.shopId), {
        now: new Date("2026-12-08T12:00:00Z"),
        heldMinor: await heldMinorForShop(fresh.shopId),
        pendingRequestMinor: 0,
        refundReservedMinor: reservedMinor,
      });
      return { reservedMinor, availableMinor: balance.availableMinor };
    };

    const first = await decide(firstCase, 5000, lineOne);
    expect(first.status).toHaveBeenCalledWith(200);
    let order = await prisma.orders.findUnique({ where: { id: orderId } });
    expect(order?.refundedMinor).toBe(5000);
    expect(order?.refundSettledMinor).toBe(5000);
    // The money went back, so nothing is reserved for it: the reversal is in the wallet and a
    // reservation on top would take it twice. The reversal is the seller's share of what went
    // back - 90% of 50.00 on an order whose fee is 10% - so the wallet reads 270.00 less 45.00.
    expect(await walletNow()).toEqual({ reservedMinor: 0, availableMinor: 22500 });

    const second = await decide(secondCase, 10000, lineTwo);
    expect(second.status).toHaveBeenCalledWith(200);
    order = await prisma.orders.findUnique({ where: { id: orderId } });
    // One running total, both decisions in it.
    expect(order?.refundedMinor).toBe(15000);
    expect(order?.refundSettledMinor).toBe(15000);
    expect(order?.refundStatus).toBe("refunded");

    const reversals = (await rowsFor(orderId)).filter((row) => row.entryType === "sale_reversal");
    // Each reversal is priced off the credit, not off the order's money: the seller's share of
    // each decision, 45.00 and 90.00, so the two together take the seller's share of the pool.
    expect(reversals.map((row) => row.amountMinor).sort((a: number, b: number) => a - b)).toEqual([4500, 9000]);
    // 270.00 earned less the seller's share of BOTH decisions, 135.00. Short by the pool, which is
    // neither decision: the 50.00 decision alone would read 225.00 and the 100.00 one alone 180.00.
    const after = await walletNow();
    expect(after).toEqual({ reservedMinor: 0, availableMinor: 13500 });
    expect(after.availableMinor).not.toBe(22500);
    expect(after.availableMinor).not.toBe(18000);
  }, 30000);

  it("releases without moving the wallet, then takes the pool once and finds nothing left the second time", async () => {
    // The two assertions the row named and the first cut did not carry, on the arm where they are
    // reachable: a cash order, whose decision is settled by hand rather than by the provider.
    //
    // One release, one settle, one second settle - and the release is the call the decision route
    // itself makes, releaseOrderMoneyAfterCommit, not a stand-in for it.
    const fresh = await makeShop();
    const orderId = await makeOrder({
      shopId: fresh.shopId,
      total: 300,
      platformFeeMinor: 3000,
      paymentMethod: "Cash on Delivery",
      fundsHeldBy: null,
      deliveredAt: "2026-11-18T10:00:00Z",
    });
    await setOrder(orderId, { cashRemittedAt: new Date("2026-11-19T10:00:00Z") });

    const hex = () => require("crypto").randomBytes(12).toString("hex");
    const productId = hex();
    const lineOne = hex();
    await prisma.order_items.create({ data: { id: lineOne, orderId, productId, quantity: 1, price: 150 } as any });
    ordersWithLines.push(orderId);
    await syncSellerLedgerForOrder(orderId);

    const caseId = hex();
    await prisma.order_cases.create({
      data: {
        id: caseId,
        orderId,
        helpRequestId: hex(),
        userId: hex(),
        shopId: fresh.shopId,
        type: "not_received",
        status: "open",
        openedAt: new Date("2026-12-01T09:00:00Z"),
      } as any,
    });

    const cases = require("../../apps/order-service/src/controllers/order/cases");
    const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
    const next = jest.fn();
    await cases.decide(
      { params: { id: caseId }, body: { outcome: "partial_refund", amountMinor: 5000, lineIds: [lineOne] }, user: { id: ADMIN_ID } } as any,
      res,
      next,
    );
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);

    // The wallet read the withdrawal route makes: the held figure, the pending requests, and the
    // reservation asked for rather than stated.
    const { reservedRefundHoldMinorForShop } = require("../../apps/order-service/src/utils/seller-ledger-write");
    const walletNow = async () => {
      const reservedMinor = await reservedRefundHoldMinorForShop(fresh.shopId);
      const balance = walletBalanceOf(await readShopLedger(fresh.shopId), {
        now: new Date("2026-12-08T12:00:00Z"),
        heldMinor: await heldMinorForShop(fresh.shopId),
        pendingRequestMinor: 0,
        refundReservedMinor: reservedMinor,
      });
      return { reservedMinor, availableMinor: balance.availableMinor };
    };

    // The decision route releases the order's money itself, after its transaction commits
    // (case-decision.ts:2646 calls releaseOrderMoneyAfterCommit). So the release has already run
    // by the time this case can look, and what it did to the wallet is readable: the whole 50.00
    // gap between the 300.00 earned and the 250.00 available is the reservation, and no reversal
    // row exists yet, so the release itself moved nothing.
    const releasedOrder = await prisma.orders.findUnique({ where: { id: orderId } });
    expect(releasedOrder?.releasedMinor).not.toBeNull();
    expect((await rowsFor(orderId)).filter((row) => row.entryType === "sale_reversal")).toHaveLength(0);
    const afterRelease = await walletNow();
    expect(afterRelease).toEqual({ reservedMinor: 5000, availableMinor: 25000 });
    expect(30000 - afterRelease.availableMinor).toBe(afterRelease.reservedMinor);

    // The same call a second time writes nothing, and the figure a withdrawal is capped by is
    // exactly where it was: a release is once per order.
    const { releaseOrderMoneyAfterCommit } = require("../../apps/order-service/src/utils/case-release");
    const againRelease = await releaseOrderMoneyAfterCommit({ orderId, caseId, now: new Date("2026-12-08T12:00:00Z") });
    expect(againRelease.released).toBe(false);
    expect((againRelease as any).reason).toBe("already_released");
    expect(await walletNow()).toEqual(afterRelease);

    // The hand settle takes the seller's share of the pool: one reversal, the whole decision,
    // because a cash order's credit carries no platform fee.
    const { settleManualRefund } = require("../../apps/order-service/src/utils/case-decision");
    const settled = await settleManualRefund({ caseId, adminId: "admin_1", reference: "VC-1" });
    expect(settled.ok).toBe(true);
    const afterFirst = (await rowsFor(orderId)).filter((row) => row.entryType === "sale_reversal");
    expect(afterFirst).toHaveLength(1);
    expect(afterFirst[0].amountMinor).toBe(5000);
    // Held, then taken: the money was reserved and the reversal joins it, so the figure the seller
    // sees does not move when the refund settles.
    expect(await walletNow()).toEqual({ reservedMinor: 0, availableMinor: 25000 });

    // The second settle is refused by the case's own status gate - `not_manual_pending`, at
    // case-decision.ts:573-578 - because the first settle closed the case; nothing prices on that
    // path at all. The gate is not what protects the money, though: with it disabled the second
    // settle answers {ok: true, closedWithoutPayout: "hand_payout_recorded"} and the reversal list
    // is still [5000], because the arm behind it finds the hand payout already recorded and closes
    // the case without paying (case-decision.ts:890). What the gate buys is the answer, not the
    // guarantee - so the assertion on `not_manual_pending` is load-bearing for the answer, and the
    // arithmetic that refuses on its own is pinned separately by the direct call after this.
    //
    // Asserted as the absence of a row, not as a row of zero: "wrote no reversal" and "wrote a
    // reversal of nothing" are different states.
    const again = await settleManualRefund({ caseId, adminId: "admin_1", reference: "VC-1" });
    // Refused at the case's own status, which is where a second hand settle stops: the first one
    // closed the case, so there is nothing waiting to be settled.
    expect(again.ok).toBe(false);
    expect((again as any).reason).toBe("not_manual_pending");
    const afterSecond = (await rowsFor(orderId)).filter((row) => row.entryType === "sale_reversal");
    expect(afterSecond).toHaveLength(1);
    expect(afterSecond.map((row) => row.amountMinor)).toEqual([5000]);
    expect((await walletNow()).availableMinor).toBe(25000);

    // The pricing refuses independently of that gate, which is the guarantee a later refactor
    // could quietly take away. `reversalEntryFor` is asked the way the settle asks it: the order's
    // view as refunded, the net its rows record (30000 credited less the 5000 reversal), and the
    // next sequence. Nothing is owed, so it answers null rather than an entry of zero.
    const { reversalEntryFor } = require("../../packages/utils/seller-ledger");
    const settledOrder = await prisma.orders.findUnique({ where: { id: orderId } });
    const rowsForOrder = await rowsFor(orderId);
    const credited = rowsForOrder
      .filter((row) => row.entryType === "sale_earning" && row.direction === "credit")
      .reduce((total, row) => total + Number(row.amountMinor), 0);
    const reversed = rowsForOrder
      .filter((row) => row.entryType === "sale_reversal" && row.direction === "debit")
      .reduce((total, row) => total + Number(row.amountMinor), 0);
    expect(credited - reversed).toBe(25000);
    expect(
      reversalEntryFor({ ...(settledOrder as any), refundStatus: "refunded" }, credited - reversed, { reversalSeq: 2 }),
    ).toBeNull();
  }, 30000);

  it("reserves the seller's share of a decision the platform has not paid out, and the withdrawal reads it", async () => {
    // The other half of the same pool: a decision that leaves the refund committed and unsettled.
    // A cash-on-delivery order is paid by hand, so the decision records the money without moving
    // it - refundStatus stays manual_pending, no reversal is written, and the seller's share of
    // that decision is money they cannot ask for. That figure is what the withdrawal route reads.
    const fresh = await makeShop();
    const orderId = await makeOrder({
      shopId: fresh.shopId,
      total: 300,
      platformFeeMinor: 3000,
      paymentMethod: "Cash on Delivery",
      fundsHeldBy: null,
      deliveredAt: "2026-11-18T10:00:00Z",
    });
    await setOrder(orderId, { cashRemittedAt: new Date("2026-11-19T10:00:00Z") });

    const hex = () => require("crypto").randomBytes(12).toString("hex");
    const productId = hex();
    const lineOne = hex();
    await prisma.order_items.create({ data: { id: lineOne, orderId, productId, quantity: 1, price: 150 } as any });
    ordersWithLines.push(orderId);
    await syncSellerLedgerForOrder(orderId);
    // Cash on delivery pays the seller the whole 300.00: the buyer hands it over, so the platform's
    // fee is not taken out of a credit it never held.
    expect((await rowsFor(orderId)).filter((row) => row.entryType === "sale_earning").map((row) => row.amountMinor)).toEqual([30000]);

    const caseId = hex();
    await prisma.order_cases.create({
      data: {
        id: caseId,
        orderId,
        helpRequestId: hex(),
        userId: hex(),
        shopId: fresh.shopId,
        type: "not_received",
        status: "open",
        openedAt: new Date("2026-12-01T09:00:00Z"),
      } as any,
    });

    const cases = require("../../apps/order-service/src/controllers/order/cases");
    const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
    const next = jest.fn();
    await cases.decide(
      { params: { id: caseId }, body: { outcome: "partial_refund", amountMinor: 5000, lineIds: [lineOne] }, user: { id: ADMIN_ID } } as any,
      res,
      next,
    );
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);

    const order = await prisma.orders.findUnique({ where: { id: orderId } });
    // Recorded, not paid: the money is committed and the status says so, and nothing has gone back.
    expect(order?.refundedMinor).toBe(5000);
    expect(order?.refundStatus).toBe("manual_pending");
    expect((await rowsFor(orderId)).filter((row) => row.entryType === "sale_reversal")).toHaveLength(0);

    const { reservedRefundHoldMinorForShop } = require("../../apps/order-service/src/utils/seller-ledger-write");
    const reservedMinor = await reservedRefundHoldMinorForShop(fresh.shopId);
    // The seller's share of the committed 50.00, held from the moment the decision exists. On a
    // cash order that share is the whole 50.00: the credit was the full 300.00, so no fee comes
    // out of it.
    expect(reservedMinor).toBe(5000);
    const balance = walletBalanceOf(await readShopLedger(fresh.shopId), {
      now: new Date("2026-12-08T12:00:00Z"),
      heldMinor: await heldMinorForShop(fresh.shopId),
      pendingRequestMinor: 0,
      refundReservedMinor: reservedMinor,
    });
    expect(balance.availableMinor).toBe(25000);
    expect(balance.refundReservedMinor).toBe(5000);
  }, 30000);
});

// ---------------------------------------------------------------------------
// The reserved hold over both shop-key types (row 2418).
//
// Every order in this file is seeded with `shopId: { $oid: ... }`, and the hold's match is the
// raw pipeline `orderIdEitherType` builds, which asks for both forms because `orders.shopId` is
// `@db.ObjectId` and live rows hold the plain string too. With only objectId-typed orders in the
// fixture the case cannot tell a both-form read from a one-form one: 18000 is what either answers.
// The two cases below seed one of each and pin the difference - the total, and the number a
// narrowed read gives instead.
// ---------------------------------------------------------------------------
describe("a shop's reserved hold over both shop-key types", () => {
  /** The same fixture order, with its shop key stored the way the live rows store it: a plain string. */
  const storeShopKeyAsString = async (orderId: string, shop: string) => {
    const res: any = await prisma.$runCommandRaw({
      update: "orders",
      updates: [{ q: { _id: { $oid: orderId } }, u: { $set: { shopId: shop } } }],
    });
    const changed = res?.nModified ?? res?.n ?? 0;
    if (changed !== 1) {
      throw new Error(`rewriting the shop key of order ${orderId} changed ${changed} rows`);
    }
  };

  /**
   * The hold computed through a client whose order read is narrowed to one key form - the shape the
   * pipeline would have if `orderIdEitherType` were written as a single `$oid` match. It exists to
   * make the case fail if the read ever stops asking for both, which is the only way a fixture with
   * one key form can be told from a query that only looks at one.
   */
  const holdOverOneKeyForm = async (shop: string, form: "objectId" | "string"): Promise<number> => {
    const { reservedRefundHoldMinorForShop } = require("../../apps/order-service/src/utils/seller-ledger-write");
    const narrowed = new Proxy(prisma as any, {
      get(target, prop, receiver) {
        if (prop !== "orders") return Reflect.get(target, prop, receiver);
        const orders = target.orders;
        return new Proxy(orders, {
          get(orderTarget, orderProp, orderReceiver) {
            if (orderProp !== "aggregateRaw") return Reflect.get(orderTarget, orderProp, orderReceiver);
            return (args: any) => {
              const pipeline = JSON.parse(JSON.stringify(args?.pipeline ?? []));
              const match = pipeline.find((stage: any) => stage?.$match && stage.$match.shopId);
              if (!match) throw new Error("the hold's pipeline no longer matches on shopId");
              match.$match.shopId = form === "objectId" ? { $oid: shop } : shop;
              return orderTarget.aggregateRaw({ ...args, pipeline });
            };
          },
        });
      },
    });
    return reservedRefundHoldMinorForShop(shop, narrowed);
  };

  it("holds over an objectId-typed order and a string-typed order together, where a one-form read sees one", async () => {
    const fresh = await makeShop(0);
    const objectTyped = await makeReservedRefundOrder(fresh.shopId);
    const stringTyped = await makeReservedRefundOrder(fresh.shopId);
    await storeShopKeyAsString(stringTyped, fresh.shopId);

    await syncSellerLedgerForOrder(objectTyped);
    await syncSellerLedgerForOrder(stringTyped);

    // Each order earns 450.00 and reserves a 200.00 refund, so each holds 180.00. Two orders on one
    // shop hold 360.00 - and the shop has to be asked for both forms of its key to see them.
    expect(await reservedHoldFor(fresh.shopId)).toBe(36000);

    // The control, and the reason this case exists: the same read narrowed to one key form answers
    // half the hold, which is what the assertion above would be worth if the match were one-form.
    expect(await holdOverOneKeyForm(fresh.shopId, "objectId")).toBe(18000);
    expect(await holdOverOneKeyForm(fresh.shopId, "string")).toBe(18000);

    // And the figure the seller reads carries the whole hold, not half of it.
    const wallet = await readWallet(fresh);
    expect(wallet.wallet.refundReservedMinor).toBe(36000);
  }, 30000);
});
