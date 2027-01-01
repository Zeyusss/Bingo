/**
 * A payout and a refund's reversal, at the same moment, against a real MongoDB.
 *
 * Why this file exists: the payout writes `withdrawal_requests` and its ledger row, and a
 * refund's reversal writes the order, the case and its own ledger row. They touch no common
 * document, so before the shop's wallet lock two transactions over disjoint documents both
 * committed from one snapshot: the payout read a balance that still counted the seller's
 * share, the reversal took that share away, and both landed. The seller was paid money the
 * balance never held and the shop read negative - a write skew, and no amount of reading the
 * balance inside the transaction fixes it, because the read is only as good as its snapshot.
 *
 * A mocked client cannot show this. The property is that two transactions over one document
 * cannot both commit - a property of the database - so this drives the real pay transition
 * and the real ledger writer against a real replica set, and holds the reversal's transaction
 * open between its write and its commit so the payout has to collide with it rather than
 * merely follow it.
 *
 * The assertion that carries the behaviour is the last one: the shop's balance does not end
 * up below zero. A count of conflicts would pass on a tree that retried forever.
 *
 * Needs a replica set:
 *   MONGO_TEST_URL='mongodb://localhost:27017/bingo_test?replicaSet=rs0&directConnection=true' npm run test:integration
 */
const url = process.env.MONGO_TEST_URL ?? "";

let prisma: any;
let decideWithdrawalById: any;
let syncSellerLedgerForOrder: any;
let syncSellerLedgerInTransaction: any;
let readShopLedger: any;
let heldMinorForShop: any;
let reservedRefundHoldMinorForShop: any;
let walletBalanceOf: any;

const hexId = () =>
  Array.from({ length: 24 }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");

const insert = async (collection: string, document: Record<string, unknown>) => {
  const res: any = await prisma.$runCommandRaw({ insert: collection, documents: [document] });
  if (res.n !== 1) throw new Error(`insert into ${collection} failed: ${JSON.stringify(res)}`);
};

/** The order total, the platform's cut, and what is left for the seller, in piastres. */
const TOTAL_MINOR = 50_000;
const FEE_MINOR = 5_000;
const EARNING_MINOR = TOTAL_MINOR - FEE_MINOR;

const makeShop = async () => {
  const seller = hexId();
  const shop = hexId();
  const now = new Date().toISOString();
  await insert("sellers", {
    _id: { $oid: seller },
    name: "Wallet Lock Seller",
    email: `lock-${seller}@example.test`,
    phone_number: `+2002${seller.slice(0, 8)}`,
    country: "EG",
    password: "x",
    createdAt: { $date: now },
    updatedAt: { $date: now },
  });
  await insert("shops", {
    _id: { $oid: shop },
    name: `Lock Shop ${shop.slice(0, 6)}`,
    slug: `lock-${shop}`,
    category: [],
    address: "Cairo",
    socialLinks: [],
    sellerId: { $oid: seller },
    createdAt: { $date: now },
    updatedAt: { $date: now },
  });
  return { shopId: shop, sellerId: seller };
};

/** A delivered, platform-held card order whose money has matured into the wallet. */
const makeEarnedOrder = async (shopId: string) => {
  const id = hexId();
  const now = new Date().toISOString();
  await insert("orders", {
    _id: { $oid: id }, stateVersion: 0,
    shopId: { $oid: shopId },
    userId: { $oid: hexId() },
    products: [],
    total: TOTAL_MINOR / 100,
    status: "Paid",
    paymentMethod: "Card",
    platformFeeMinor: FEE_MINOR,
    platformFeeRecordedAt: { $date: "2026-11-20T10:00:00Z" },
    fundsHeldBy: "platform",
    deliveryStatus: "Delivered",
    deliveredAt: { $date: "2026-11-25T10:00:00Z" },
    isDeleted: false,
    // The SALE, which is where the release clock starts: a week before the delivery, so the sale
    // clock runs out on 2026-12-02 and the delivery floor - the 25th plus the three-day buffer - is
    // the earlier of the two. This is the half of the rule this fixture is for: money that has
    // matured into the wallet, so the balance this spec reads is the seller's to withdraw.
    createdAt: { $date: "2026-11-18T10:00:00Z" },
    updatedAt: { $date: now },
  });
  return id;
};

const makeApprovedRequest = async (shopId: string, sellerId: string, amountMinor: number) => {
  const id = hexId();
  const now = new Date().toISOString();
  await insert("withdrawal_requests", {
    _id: { $oid: id },
    shopId: { $oid: shopId },
    sellerId: { $oid: sellerId },
    amountMinor,
    currency: "EGP",
    methodId: { $oid: hexId() },
    methodType: "vodafone_cash",
    methodIdentifierHash: `hash-${id}`,
    methodMasked: "Vodafone ****5678",
    status: "approved",
    idempotencyKey: `req-${id}`,
    requestedAt: { $date: now },
    decidedAt: { $date: now },
    updatedAt: { $date: now },
  });
  return id;
};

const availableFor = async (shopId: string, client: any = prisma) =>
  walletBalanceOf(await readShopLedger(shopId, {}, client), {
    now: new Date(),
    heldMinor: await heldMinorForShop(shopId, client),
    reservedRefundMinor: undefined,
    refundReservedMinor: await reservedRefundHoldMinorForShop(shopId, client),
    pendingRequestMinor: 0,
  }).availableMinor;

beforeAll(async () => {
  if (!/replicaSet|mongodb\+srv/.test(url)) {
    throw new Error(
      "test:integration needs MONGO_TEST_URL pointing at a replica set, for example " +
        "'mongodb://localhost:27017/bingo_test?replicaSet=rs0&directConnection=true'.",
    );
  }
  process.env.DATABASE_URL = url;
  process.env.STRIPE_SECRET_KEY = process.env.STRIPE_SECRET_KEY ?? "sk_test_wallet_lock_spec";
  process.env.KAFKA_ENABLED = "false";

  prisma = require("@packages/libs/prisma").default;

  // The indexes `prisma db push` creates in a deployed database, because the properties
  // under test are the database's: one ledger row per movement, and one lock row per shop.
  await prisma.$runCommandRaw({
    createIndexes: "ledger_entries",
    indexes: [{ key: { idempotencyKey: 1 }, name: "idempotencyKey_1", unique: true }],
  });
  await prisma.$runCommandRaw({
    createIndexes: "wallet_locks",
    indexes: [{ key: { shopId: 1 }, name: "shopId_1", unique: true }],
  });

  const writer = require("../../apps/order-service/src/utils/seller-ledger-write");
  syncSellerLedgerForOrder = writer.syncSellerLedgerForOrder;
  syncSellerLedgerInTransaction = writer.syncSellerLedgerInTransaction;
  readShopLedger = writer.readShopLedger;
  heldMinorForShop = writer.heldMinorForShop;
  reservedRefundHoldMinorForShop = writer.reservedRefundHoldMinorForShop;
  walletBalanceOf = require("../../packages/utils/seller-ledger").walletBalanceOf;
  decideWithdrawalById = require("../../apps/order-service/src/utils/withdrawal-decide").decideWithdrawalById;
});

afterAll(async () => {
  if (prisma) await prisma.$disconnect();
});

describe("a payout racing a refund's reversal on one shop", () => {
  it("cannot both commit: the payout re-reads after the reversal and refuses", async () => {
    const { shopId, sellerId } = await makeShop();
    const orderId = await makeEarnedOrder(shopId);

    // The earning row, written by the real writer, so the wallet counts money the way it does
    // in production rather than the way a fixture hopes it does.
    await syncSellerLedgerForOrder(orderId);
    expect(await availableFor(shopId)).toBe(EARNING_MINOR);

    const requestId = await makeApprovedRequest(shopId, sellerId, EARNING_MINOR);

    // The reversal's transaction, held open between its write and its commit.
    let releaseReversal!: () => void;
    const holdReversalOpen = new Promise<void>((resolve) => (releaseReversal = resolve));
    let reversalHasWritten!: () => void;
    const written = new Promise<void>((resolve) => (reversalHasWritten = resolve));

    const reversal = prisma.$transaction(
      async (tx: any) => {
        await tx.orders.updateMany({
          where: { id: orderId },
          data: { refundStatus: "refunded", refundedMinor: TOTAL_MINOR },
        });
        await syncSellerLedgerInTransaction(orderId, tx, { refundSettled: true });
        reversalHasWritten();
        await holdReversalOpen;
      },
      { timeout: 20_000 },
    );

    await written;

    // The payout, held by the seam between its balance read and its write. That gap is the
    // race: the balance it just read is the truth as of its snapshot, and the reversal
    // commits inside the gap. No timing is involved - the test decides when the gap closes.
    let payoutHasRead!: () => void;
    const read = new Promise<void>((resolve) => (payoutHasRead = resolve));
    let letPayoutProceed!: () => void;
    const proceed = new Promise<void>((resolve) => (letPayoutProceed = resolve));
    let held = false;

    const payout = decideWithdrawalById(
      {
        id: requestId,
        action: "pay",
        actor: "admin",
        actorId: hexId(),
        settledMinor: EARNING_MINOR,
        payoutReference: "PMB-LOCK-1",
        settlementExpectation: "instant",
        customerBearsFees: true,
      },
      prisma,
      {
        afterBalanceRead: async (attempt: number) => {
          if (held || attempt > 1) return;
          held = true;
          payoutHasRead();
          await proceed;
        },
      },
    );

    await read;
    // The reversal commits while the payout is sitting between its read and its write.
    releaseReversal();
    await reversal;
    // Read here, between the reversal committing and the payout's attempt resuming, so the two
    // reads bracket the payout's attempt and nothing else. The reversal legitimately moves money,
    // so a read taken before it commits would make the comparison below fail for the right
    // reason and the wrong claim.
    const balanceAfterReversal = await availableFor(shopId);
    letPayoutProceed();

    const outcome = await payout;

    // What the lock buys, stated as money: the shop is never paid the share a refund took
    // back. The payout's first attempt read a wallet that still counted it, so the only thing
    // that can stop that attempt landing is the write it makes to the shop's lock after the
    // reversal already wrote it - the transaction aborts, the retry re-reads, and it refuses.
    // Compared to the balance the reversal left rather than to zero. The line this replaced,
    // `>= 0`, was not vacuous: it could see a balance driven negative, and with the lock write
    // made a no-op the payout lands and the balance goes to -45000, which reds it. What it could
    // not see is the claim the comment above makes - that the refused attempt moved no money -
    // which is the balance being the same after the attempt.
    expect(await availableFor(shopId)).toBe(balanceAfterReversal);
    expect(outcome.ok).toBe(false);
    expect(String(outcome.message ?? "")).toContain("The wallet held");

    const after = await prisma.withdrawal_requests.findUnique({ where: { id: requestId } });
    expect(String(after.status)).toBe("approved");
    expect(after.payRefusedAt).toBeTruthy();
  }, 60_000);
});
