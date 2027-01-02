/**
 * Row 1102: a lost chargeback closed on an order whose refund was still queued.
 *
 * This is the half of the row that only a real database can answer. The close writes
 * the loss and asks the ledger writer for the seller's debit in one transaction, the
 * writer derives that debit from the fields the same commit wrote, and the wallet is
 * the ledger summed - three steps that a mocked Prisma can only agree with whatever
 * the code believes. Measured here on a replica set, with the order, the ledger rows
 * and the balance read back.
 *
 * Only the provider is stubbed, because there is no Stripe in this box and the question
 * is what the order and the wallet end up saying, not what Stripe answers. The answer
 * is the one the close acts on when nothing is live: the queued refund is not owed.
 *
 * Needs a replica set:
 *   MONGO_TEST_URL='mongodb://localhost:27017/bingo_test?replicaSet=rs0&directConnection=true' npm run test:integration
 */
jest.mock("../../apps/order-service/src/utils/processRefund", () => ({
  // `refundStateAtProvider` answers a bare state string - it is `refundAtProvider` that wraps one
  // with the provider's refund ids - and this stub used to answer the wrapper's shape. Nothing
  // noticed while the close compared the answer with `===` against three strings: an object matched
  // none of them and the close fell through to the "nothing is live" arm, which is what this file
  // wants, so the case was green without the arm it names ever being read. The refusal that now
  // treats an unreadable answer as "cannot tell" is what made the shape matter, so the stub answers
  // what the function answers.
  refundStateAtProvider: jest.fn(async () => "none"),
}));

process.env.DATABASE_URL = process.env.MONGO_TEST_URL;

const hexId = () =>
  Array.from({ length: 24 }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");

// The stamp the dispute handler writes, verbatim: the close matches it by reason, and a
// paraphrase would be refused as a stamp some other decision wrote.
const DISPUTE_REASON =
  "A chargeback was opened on this payment. This order is held, and nothing moves on it, until the bank's decision is recorded.";

let prisma: any;
let closeLostChargeback: any;
let walletBalanceOf: any;
let readShopLedger: any;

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
    name: "Chargeback Close Spec Seller",
    email: `chargeback-close-${seller}@example.test`,
    phone_number: `+2001${seller.slice(0, 8)}`,
    country: "EG",
    password: "x",
    createdAt: { $date: now.toISOString() },
    updatedAt: { $date: now.toISOString() },
  });
  await insert("shops", {
    _id: { $oid: shop },
    name: `Chargeback Close Spec Shop ${shop.slice(0, 6)}`,
    slug: `chargeback-close-${shop}`,
    category: [],
    address: "Cairo",
    socialLinks: [],
    sellerId: { $oid: seller },
    createdAt: { $date: now.toISOString() },
    updatedAt: { $date: now.toISOString() },
  });
  return { shopId: shop };
};

/**
 * A paid order the bank has taken back, whose refund was still in the refund path.
 *
 * 500.00 charged with a 50.00 fee leaves the seller 450.00 - 45000 piastres - which is
 * the amount the debit has to be, so the arithmetic can be checked by hand.
 */
const makeOrder = async (shopId: string) => {
  const id = hexId();
  const now = new Date();
  await insert("orders", {
    _id: { $oid: id }, stateVersion: 0,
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
    createdAt: { $date: now.toISOString() },
    updatedAt: { $date: now.toISOString() },
  });
  return id;
};

/**
 * A cancelled order the bank has taken back, whose refund was still in the refund path.
 *
 * The shape nothing could clear: the close refused it on the status, the clear action's list does
 * not hold Cancelled, and a cancelled order has no case. Same money as the paid fixture above so the
 * two can be read side by side.
 */
const makeCancelledOrder = async (shopId: string) => {
  const id = hexId();
  const now = new Date();
  await insert("orders", {
    _id: { $oid: id }, stateVersion: 0,
    shopId: { $oid: shopId },
    userId: { $oid: hexId() },
    products: [],
    total: 500,
    status: "Cancelled",
    paymentMethod: "Card",
    paymentIntentId: `pi_${id}`,
    platformFeeMinor: 5000,
    platformFeeRecordedAt: { $date: now.toISOString() },
    deliveryStatus: "Returned",
    fundsHeldBy: "platform",
    isDeleted: false,
    refundStatus: "pending",
    refundedMinor: 0,
    refundOwedMinor: 20000,
    needsReconciliationAt: { $date: "2026-12-06T08:00:00Z" },
    reconciliationReason: DISPUTE_REASON,
    createdAt: { $date: now.toISOString() },
    updatedAt: { $date: now.toISOString() },
  });
  return id;
};

/**
 * A refunded order the bank has taken money back on: the shape nothing writes the loss for.
 *
 * The dispute handler skips a refunded order's wallet sync, so the roll-up finds no debit under the id
 * it named and leaves the figure alone - the row keeps a stamp, a named dispute and no figure.
 */
const makeSettledRefundOrder = async (
  shopId: string,
  options: { total?: number; disputeId?: string; refundedMinor?: number; paymentIntentId?: string } = {},
) => {
  const id = hexId();
  const now = new Date();
  const disputeId = options.disputeId ?? `dp_${id}`;
  await insert("orders", {
    _id: { $oid: id }, stateVersion: 0,
    shopId: { $oid: shopId },
    userId: { $oid: hexId() },
    products: [],
    total: options.total ?? 500,
    status: "Paid",
    paymentMethod: "Card",
    paymentIntentId: options.paymentIntentId ?? `pi_${id}`,
    platformFeeMinor: 5000,
    platformFeeRecordedAt: { $date: now.toISOString() },
    deliveryStatus: "Delivered",
    deliveredAt: { $date: "2026-11-25T10:00:00Z" },
    fundsHeldBy: "platform",
    isDeleted: false,
    refundStatus: "refunded",
    // A PARTIAL refund by default, because the cap this arm applies is the order's earning after the
    // refund: a fully refunded order earns nothing and there is no loss of the seller's left to record
    // on it (that money is the platform's, and it is the row filed for it).
    refundedMinor: options.refundedMinor ?? 20000,
    refundSettledMinor: options.refundedMinor ?? 20000,
    refundSettledBaseMinor: options.refundedMinor ?? 20000,
    chargebackDisputeId: disputeId,
    needsReconciliationAt: { $date: "2026-12-06T08:00:00Z" },
    reconciliationReason: DISPUTE_REASON,
    createdAt: { $date: now.toISOString() },
    updatedAt: { $date: now.toISOString() },
  });
  return { id, disputeId };
};

const insertDispute = async (
  orderId: string,
  disputeId: string,
  paymentIntentId: string,
  providerAmountMinor: number | null,
) => {
  await insert("chargeback_disputes", {
    _id: { $oid: hexId() },
    orderId: { $oid: orderId },
    disputeId,
    paymentIntentId,
    state: "lost",
    providerAmountMinor,
    openedAt: { $date: "2026-12-05T08:00:00Z" },
    decidedAt: { $date: "2026-12-06T08:00:00Z" },
  });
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

const close = async (orderId: string, amountMinor = 50000) => {
  const res = response();
  const next = jest.fn();
  await closeLostChargeback(
    {
      params: { orderId },
      body: { reason: "Stripe shows the dispute closed as lost", amountMinor },
      user: { id: hexId(), role: "admin" },
      requestId: "req-chargeback-close",
    },
    res,
    next,
  );
  if (next.mock.calls.length) throw next.mock.calls[0][0];
  return res;
};

const ledgerRowsFor = (orderId: string) =>
  prisma.ledger_entries.findMany({
    where: { orderId },
    select: { entryType: true, direction: true, amountMinor: true, idempotencyKey: true },
    orderBy: { idempotencyKey: "asc" },
  });

beforeAll(async () => {
  prisma = require("@packages/libs/prisma").default;
  await prisma.$connect();
  // The index is the writer's own uniqueness guard: a ledger row is keyed by the movement it
  // records, and the key is what stops a second row for one movement being written at all. It
  // is not what refuses the second close in "writes no second debit when the same close runs
  // again": that close is refused by the cleared reconciliation stamp before any write is
  // attempted, so the key is never reached.
  // Measured by running that case with no index at all and watching it stay green.
  await prisma.$runCommandRaw({
    createIndexes: "ledger_entries",
    indexes: [{ key: { idempotencyKey: 1 }, name: "idempotencyKey_1", unique: true }],
  });
  closeLostChargeback = require("../../apps/order-service/src/controllers/order/reconciliation")
    .closeLostChargeback;
  ({ walletBalanceOf } = require("@packages/utils/seller-ledger"));
  ({ readShopLedger } = require("../../apps/order-service/src/utils/seller-ledger-write"));
}, 60000);

afterAll(async () => {
  await prisma.$disconnect();
});

it("records the loss, abandons the queued refund, and takes the earning out of the wallet", async () => {
  const { shopId } = await makeShop();
  const orderId = await makeOrder(shopId);

  const res = await close(orderId);
  expect(res.code).toBe(200);

  const order = await prisma.orders.findUnique({ where: { id: orderId } });
  // 45000, the earning the wallet gave up - not the 500.00 the bank took. The row records the
  // wallet's loss, and the bank's figure travels beside it: `chargebackLossMinor` in the response
  // and in the audit row. This assertion used to say 50000, which was the shape the close wrote
  // before it started reading the figure back from the ledger; the number moved because the row
  // stopped recording a loss the wallet never gave up, not because anything else changed.
  expect(order.chargebackLostMinor).toBe(45000);
  // The two figures the same close reports, which is the split the sentence and the audit row are
  // built from: the bank's 500.00, and the 450.00 the order and the wallet hold.
  expect(res.body.chargebackLossMinor).toBe(50000);
  expect(res.body.order.chargebackLostMinor).toBe(45000);
  expect(order.chargebackLostAt).toBeInstanceOf(Date);
  expect(order.needsReconciliationAt).toBeNull();
  // The refund that was queued is gone from the order, and says why: nothing is going
  // to be sent, so a refund queue that still listed it would be asking for money the
  // bank already returned.
  expect(order.refundStatus).toBeNull();
  expect(order.refundOwedMinor).toBeNull();
  expect(String(order.refundNote)).toContain("was not sent");

  const rows = await ledgerRowsFor(orderId);
  const chargebacks = rows.filter((row: any) => row.entryType === "chargeback_loss");
  expect(chargebacks).toHaveLength(1);
  expect(chargebacks[0]).toMatchObject({ direction: "debit", amountMinor: 45000 });
  // The earning is still there at its full amount, and no won-dispute credit cancels the
  // debit. Two different states leave the balance at zero - the debit took the earning,
  // or the earning row was removed - and only the first is the design.
  const earnings = rows.filter((row: any) => row.entryType === "sale_earning");
  expect(earnings).toHaveLength(1);
  expect(earnings[0].amountMinor).toBe(45000);
  expect(rows.filter((row: any) => row.entryType === "chargeback_won")).toHaveLength(0);

  const wallet = walletBalanceOf(await readShopLedger(shopId), {
    now: new Date("2026-12-08T12:00:00Z"),
    heldMinor: 0 /* stated zero: no hold in this fixture */,
    pendingRequestMinor: 0 /* stated zero: no pending request in this fixture */,
    refundReservedMinor: 0 /* stated zero: no reserved refund in this fixture */,
  });
  expect(wallet.availableMinor).toBe(0);
  expect(wallet.chargedBackMinor).toBe(45000);
}, 60000);

it("writes no second debit when the same close runs again", async () => {
  const { shopId } = await makeShop();
  const orderId = await makeOrder(shopId);

  expect((await close(orderId)).code).toBe(200);
  // The stamp is gone, so the second call is refused before it writes anything.
  const again = await close(orderId);
  expect(again.code).toBe(409);

  const rows = await ledgerRowsFor(orderId);
  expect(rows.filter((row: any) => row.entryType === "chargeback_loss")).toHaveLength(1);
}, 60000);

it("closes a cancelled order whose payment the bank took back, after asking the provider", async () => {
  // The row nothing could clear: not Paid, so the close refused it; Cancelled, so the clear action
  // does not take it; and no case, so the case panel is not there either. The stamp stayed for good.
  const { shopId } = await makeShop();
  const orderId = await makeCancelledOrder(shopId);

  const res = await close(orderId);
  expect(res.code).toBe(200);

  const order = await prisma.orders.findUnique({ where: { id: orderId } });
  // Nothing, and that is the state this close now records. The seller was never credited for this
  // order, so the wallet gave up nothing and the planner writes no debit; a row that kept the
  // bank's 500.00 would record a loss the wallet never took, which is the shape the sibling case
  // above used to assert too. The bank's figure is not lost - it is the close's own `chargebackLossMinor`
  // below, beside the zero the order reports.
  expect(order.chargebackLostMinor).toBeNull();
  expect(res.body.order.chargebackLostMinor).toBe(0);
  expect(res.body.chargebackLossMinor).toBe(50000);
  expect(order.chargebackLostAt).toBeInstanceOf(Date);
  expect(order.needsReconciliationAt).toBeNull();
  expect(order.refundStatus).toBeNull();
  expect(order.refundOwedMinor).toBeNull();
  // The order is left as it was: this records what the bank took, and it does not complete,
  // reopen or re-price an order that was already finished.
  expect(order.status).toBe("Cancelled");
  expect(order.total).toBe(500);

  // What the wallet says is the money question, and the answer has to be that a seller who was
  // never credited for this order is not debited for it.
  const wallet = walletBalanceOf(await readShopLedger(shopId), {
    now: new Date("2026-12-08T12:00:00Z"),
    heldMinor: 0 /* stated zero: no hold in this fixture */,
    pendingRequestMinor: 0 /* stated zero: no pending request in this fixture */,
    refundReservedMinor: 0 /* stated zero: no reserved refund in this fixture */,
  });
  const rows = await ledgerRowsFor(orderId);
  console.log(
    `MEASURE cancelled close: available ${wallet.availableMinor} owed ${wallet.owedMinor} chargedBack ${wallet.chargedBackMinor} rows [${rows
      .map((r: any) => `${r.entryType}:${r.amountMinor}`)
      .join(", ")}]`,
  );
  expect(wallet.availableMinor).toBe(0);
  expect(wallet.owedMinor).toBe(0);
}, 60000);

it("refuses a cancelled order whose provider refund is still live, and writes nothing", async () => {
  // The arm this pins: the close's provider question is what a cancelled row with a queued refund
  // needs, and the status check used to return before the refund status was ever read, so the arm
  // could never fire here. Removing the provider arm turns this case green on a 200 it must not get.
  const { refundStateAtProvider } = require("../../apps/order-service/src/utils/processRefund");
  (refundStateAtProvider as jest.Mock).mockResolvedValueOnce("inflight");

  const { shopId } = await makeShop();
  const orderId = await makeCancelledOrder(shopId);

  const res = await close(orderId);
  expect(res.code).toBe(409);
  expect(String(res.body?.message ?? "")).toContain("still in flight");

  const order = await prisma.orders.findUnique({ where: { id: orderId } });
  expect(order.chargebackLostAt ?? null).toBeNull();
  expect(order.needsReconciliationAt).toBeInstanceOf(Date);
  expect(order.refundStatus).toBe("pending");
  expect(await ledgerRowsFor(orderId)).toHaveLength(0);
}, 60000);

describe("a refund that really went back, and a bank that took the payment back", () => {
  it("records the loss beside the refund, apportioned to this order and capped at what it earned", async () => {
    // One payment, two orders, one dispute larger than either order's earning. Writing the provider's
    // total onto this order would over-record the loss here and under-record it on the sibling, which is
    // the mistake the raw figure makes and the reason the share comes from the ledger's own arithmetic.
    const { shopId } = await makeShop();
    const paymentIntentId = `pi_shared_${hexId()}`;
    const disputeId = `dp_shared_${hexId()}`;
    const mine = await makeSettledRefundOrder(shopId, { total: 500, disputeId, paymentIntentId });
    await makeSettledRefundOrder(shopId, { total: 300, disputeId, paymentIntentId, refundedMinor: 0 });
    await insertDispute(mine.id, disputeId, paymentIntentId, 60000);

    const before = await prisma.orders.findUnique({ where: { id: mine.id } });
    const res = await close(mine.id);
    expect(res.code).toBe(200);

    const after = await prisma.orders.findUnique({ where: { id: mine.id } });
    // The share is this order's part of the disputed payment - 600.00 of 800.00 across two orders whose
    // totals are 500 and 300 puts 375.00 on this one - and the cap is what the order still earned after
    // its 200.00 refund: the fee is taken on what is left, 300.00, so 10% of it leaves 270.00. The
    // smaller of the two is what is recorded, and the raw dispute total would have written 600.00 here.
    expect(after.chargebackLostMinor).toBe(27000);
    expect(after.chargebackLostAt).toBeInstanceOf(Date);
    expect(after.needsReconciliationAt).toBeNull();
    // The three refund columns are read back rather than assumed: this write exists to keep them.
    expect(after.refundStatus).toBe("refunded");
    expect(after.refundedMinor).toBe(before.refundedMinor);
    expect(after.refundSettledMinor).toBe(before.refundSettledMinor);
    expect(after.refundSettledBaseMinor).toBe(before.refundSettledBaseMinor);
    // And nothing moved in the wallet: the refund's own reversal already took the seller's share.
    expect(await ledgerRowsFor(mine.id)).toHaveLength(0);
  }, 60000);

  it("refuses when the provider's dispute carries no amount, and writes nothing", async () => {
    const { shopId } = await makeShop();
    const paymentIntentId = `pi_nofigure_${hexId()}`;
    const disputeId = `dp_nofigure_${hexId()}`;
    const order = await makeSettledRefundOrder(shopId, { disputeId, paymentIntentId });
    await insertDispute(order.id, disputeId, paymentIntentId, null);

    const res = await close(order.id);
    expect(res.code).toBe(409);
    expect(String(res.body?.message ?? "")).toContain("carries no amount");

    const after = await prisma.orders.findUnique({ where: { id: order.id } });
    expect(after.chargebackLostMinor ?? null).toBeNull();
    expect(after.needsReconciliationAt).toBeInstanceOf(Date);
  }, 60000);

  it("refuses a fully refunded order, because there is no earning of the seller's left to lose", async () => {
    // The boundary this arm has: a fully refunded order earns nothing, so the money the bank took out of
    // it is the platform's rather than the seller's. Recording it here would put a figure on the seller's
    // column for a loss they had already given back through the refund's own reversal.
    const { shopId } = await makeShop();
    const paymentIntentId = `pi_full_${hexId()}`;
    const disputeId = `dp_full_${hexId()}`;
    const order = await makeSettledRefundOrder(shopId, {
      total: 500,
      disputeId,
      paymentIntentId,
      refundedMinor: 50000,
    });
    await insertDispute(order.id, disputeId, paymentIntentId, 50000);

    const res = await close(order.id);
    expect(res.code).toBe(409);
    expect(String(res.body?.message ?? "")).toContain("earned the seller nothing");
    const after = await prisma.orders.findUnique({ where: { id: order.id } });
    expect(after.chargebackLostMinor ?? null).toBeNull();
  }, 60000);
});
