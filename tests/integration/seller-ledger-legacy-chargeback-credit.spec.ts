/**
 * The repair pass's chargeback arm on the case it used to skip: a debit keyed per order.
 *
 * A debit written before chargebacks carried their dispute's identity is keyed
 * `order:<id>:chargeback`, so the row cannot say whether the chargeback was won. The arm
 * used to count those rows and stop. It now asks the order's disputes - `state` is what says
 * whether the chargeback was won - and hands a single won dispute to the writer, which
 * claims the legacy debit under `order:<id>:chargeback:won`, sized against what the wallet
 * already holds back rather than against the debit alone.
 *
 * Why this is measured on a real database: the arm reads `chargeback_disputes` and then the
 * order's chargeback credits through the real client, and the writer sizes its plan from the
 * ledger rows it reads in the same call. Both halves are Prisma selection over real
 * documents. A mocked client can only agree with whatever shape the code happens to send it,
 * which is how the double credit this file now pins was invisible to the unit cases.
 *
 * What it does not cover: the dispute handler that writes the row in the first place, and the
 * bank. Both are upstream of this arm.
 *
 * Needs a replica set:
 *   npm run test:integration:mongo -- tests/integration/seller-ledger-legacy-chargeback-credit.spec.ts
 */
const hexId = () =>
  Array.from({ length: 24 }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");

let prisma: any;
let repairSellerLedger: any;
let syncSellerLedgerForOrder: any;

const insert = async (collection: string, document: Record<string, unknown>) => {
  const res: any = await prisma.$runCommandRaw({ insert: collection, documents: [document] });
  if (res.n !== 1) throw new Error(`insert into ${collection} failed: ${JSON.stringify(res)}`);
};

const makeShop = async () => {
  const seller = hexId();
  const shop = hexId();
  const now = new Date();
  await insert("sellers", {
    _id: { $oid: seller }, name: "Legacy Chargeback Seller", email: `lc-${seller}@example.test`,
    phone_number: `+2001${seller.slice(0, 8)}`, country: "EG", password: "x",
    createdAt: { $date: now.toISOString() }, updatedAt: { $date: now.toISOString() },
  });
  await insert("shops", {
    _id: { $oid: shop }, name: `Legacy Chargeback Shop ${shop.slice(0, 6)}`, slug: `lc-${shop}`,
    category: [], address: "Cairo", socialLinks: [], sellerId: { $oid: seller },
    createdAt: { $date: now.toISOString() }, updatedAt: { $date: now.toISOString() },
  });
  return { seller, shop };
};

/**
 * Touched just now, which keeps the pass's earning arms out of the measurement: both skip an
 * order whose `updatedAt` is newer than one schedule interval, and the ledger-side chargeback
 * arm has no such skip. Without it the card arm reaches the order first, and the credit it
 * writes comes from the writer's own won-dispute loop (seller-ledger-write.ts, the `for
 * (const dispute of disputes)` credit loop) rather than from this arm - the pass would then be
 * reporting a repair it did not make.
 */
const justTouched = () => new Date().toISOString();

const makeOrder = async (shopId: string, extra: Record<string, unknown> = {}) => {
  const orderId = hexId();
  const now = new Date();
  await insert("orders", {
    _id: { $oid: orderId }, stateVersion: 0, shopId: { $oid: shopId }, userId: { $oid: hexId() }, products: [],
    total: 500, status: "Paid", paymentMethod: "Card", platformFeeMinor: 5000,
    fundsHeldBy: "platform", deliveryStatus: "Delivered", isDeleted: false,
    deliveredAt: { $date: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString() },
    createdAt: { $date: now.toISOString() }, updatedAt: { $date: justTouched() },
    ...extra,
  });
  return orderId;
};

/** The earning the order had before the bank took it back. A legacy debit only exists where
 *  an earning did, and the writer's chargeback block is gated on rows it can plan against. */
const insertEarning = async (shopId: string, orderId: string, amountMinor = 50000) => {
  const now = new Date();
  await insert("ledger_entries", {
    _id: { $oid: hexId() }, orderId: { $oid: orderId }, shopId: { $oid: shopId },
    account: "seller", entryType: "sale_earning", direction: "credit", amountMinor,
    currency: "EGP", idempotencyKey: `order:${orderId}:earning`,
    availableAt: { $date: now.toISOString() }, createdAt: { $date: now.toISOString() },
  });
};

/** The debit the bank's chargeback left, keyed per order: the shape the writer still writes
 *  when an order carries a chargeback marker and has no dispute row yet. */
const insertLegacyDebit = async (shopId: string, orderId: string, amountMinor = 45000) => {
  const now = new Date();
  await insert("ledger_entries", {
    _id: { $oid: hexId() }, orderId: { $oid: orderId }, shopId: { $oid: shopId },
    account: "seller", entryType: "chargeback_loss", direction: "debit",
    amountMinor, currency: "EGP", idempotencyKey: `order:${orderId}:chargeback`,
    availableAt: null, createdAt: { $date: now.toISOString() },
  });
};

/**
 * The debit this dispute's own chargeback left, keyed per dispute rather than per order.
 *
 * This is the shape the writer's credit loop plans against: it looks up the dispute's own key,
 * not the credit's, so every call plans the same won key again and the second create is the one
 * the unique index on `idempotencyKey` has to refuse.
 */
const insertDisputeDebit = async (
  shopId: string,
  orderId: string,
  disputeId: string,
  amountMinor = 45000,
) => {
  const now = new Date();
  await insert("ledger_entries", {
    _id: { $oid: hexId() }, orderId: { $oid: orderId }, shopId: { $oid: shopId },
    account: "seller", entryType: "chargeback_loss", direction: "debit",
    amountMinor, currency: "EGP", idempotencyKey: `order:${orderId}:chargeback:${disputeId}`,
    availableAt: null, createdAt: { $date: now.toISOString() },
  });
};

/** A credit a person wrote, under their own key: the shape the arm cannot name. */
const insertManualCredit = async (shopId: string, orderId: string, amountMinor = 45000) => {
  const now = new Date();
  await insert("ledger_entries", {
    _id: { $oid: hexId() }, orderId: { $oid: orderId }, shopId: { $oid: shopId },
    account: "seller", entryType: "chargeback_won", direction: "credit", amountMinor,
    currency: "EGP", idempotencyKey: `manual:chargeback-credit:${orderId}`,
    availableAt: { $date: now.toISOString() }, createdAt: { $date: now.toISOString() },
  });
};

const insertDispute = async (orderId: string, state: string, disputeId = "dp_1") => {
  const now = new Date();
  await insert("chargeback_disputes", {
    _id: { $oid: hexId() }, orderId: { $oid: orderId }, disputeId,
    paymentIntentId: `pi_${orderId}`, state,
    openedAt: { $date: new Date(now.getTime() - 3600_000).toISOString() },
    ...(state === "open" ? {} : { decidedAt: { $date: now.toISOString() } }),
    updatedAt: { $date: now.toISOString() },
  });
};

const chargebackRows = (orderId: string) =>
  prisma.ledger_entries.findMany({
    where: { orderId, entryType: { in: ["chargeback_loss", "chargeback_won"] } },
    orderBy: { createdAt: "asc" },
  });

const creditsOf = (rows: any[]) => rows.filter((row) => row.direction === "credit");
const debitsOf = (rows: any[]) => rows.filter((row) => row.direction === "debit");

const refusalsFor = (orderId: string) =>
  prisma.ledger_refusals.findMany({ where: { orderId } });

/**
 * The pass reports a legacy debit it did not credit by one warning that names the order. The
 * counter in the result is an aggregate over every order in the database, so on a shared test
 * database `>= 1` can be satisfied by another case's row - the warning cannot, because it
 * carries the order id.
 */
const captureLogs = () => {
  const lines: string[] = [];
  const record = (...args: any[]) => {
    lines.push(args.map((arg) => String(arg)).join(" "));
  };
  const spies = [jest.spyOn(console, "log"), jest.spyOn(console, "error"), jest.spyOn(console, "warn")].map(
    (spy) => spy.mockImplementation(record),
  );
  return {
    text: () => lines.join("\n"),
    restore: () => spies.forEach((spy) => spy.mockRestore()),
  };
};

beforeAll(async () => {
  // MONGO_TEST_URL, the way every other ledger spec connects, and not DATABASE_URL: that one
  // points at the database `prisma db push` prepares, where the unique index on
  // ledger_entries.idempotencyKey already exists under Prisma's own name
  // (ledger_entries_idempotencyKey_key), so the createIndexes below refuses with
  // IndexOptionsConflict (code 85) and every case in this file fails in beforeAll - which is
  // what happened on 2bb02da6 (e2e run 48925834644, 2026-12-12). The comment that used to sit
  // on that call said the harness "pushes no indexes", which was true of no database this
  // suite runs against.
  //
  // This is also why the file was green where it was written and red in CI: on a box whose
  // DATABASE_URL points at a development database nothing has pushed a schema into, the create
  // below succeeds; in CI DATABASE_URL is the database `prisma db push` prepared one step
  // earlier, so the index is already there under another name.
  const url = process.env.MONGO_TEST_URL;
  if (!/replicaSet|mongodb\+srv/.test(String(url))) {
    throw new Error(
      "test:integration needs MONGO_TEST_URL pointing at a replica set, for example " +
        "'mongodb://localhost:27017/bingo_test?replicaSet=rs0&directConnection=true'.",
    );
  }
  process.env.DATABASE_URL = url;
  prisma = require("@packages/libs/prisma").default;
  await prisma.$connect();
  // The schema declares `idempotencyKey` unique, and production refuses a second row under one
  // key because of it. The shared test database carries no index of its own - nothing pushes a
  // schema into it - so the index is created here, under the name the other ledger specs use.
  //
  // Eight of the nine cases below would pass without it: each reads the credit key before it
  // writes, and a read cannot be refused by a missing index. The ninth - "writes no second
  // credit row when the same won dispute is synced twice" - is the one that reaches
  // `writePlanned`'s create-then-catch, and it is the reason this line is here: with this call
  // pointed at a collection that does not exist, that case is the only one that fails (measured,
  // 8 passed and 1 failed).
  await prisma.$runCommandRaw({
    createIndexes: "ledger_entries",
    indexes: [{ key: { idempotencyKey: 1 }, name: "idempotencyKey_1", unique: true }],
  });
  ({ repairSellerLedger } = require("../../apps/order-service/src/jobs/seller-ledger-repair.job"));
  ({ syncSellerLedgerForOrder } = require("../../apps/order-service/src/utils/seller-ledger-write"));
}, 60000);

afterAll(async () => {
  if (prisma) await prisma.$disconnect();
});

describe("a chargeback debit keyed per order", () => {
  it("credits it once its order has one won dispute, and a second pass writes nothing", async () => {
    const { shop } = await makeShop();
    // The run this case measures against, taken while its rows do not exist. The counters are
    // totals over every order the pass walks, so the claim is the difference this order made.
    const beforePass = await repairSellerLedger();
    const orderId = await makeOrder(shop);
    await insertEarning(shop, orderId);
    await insertLegacyDebit(shop, orderId);
    await insertDispute(orderId, "won");

    const result = await repairSellerLedger();
    // This branch writes the chargeback credit and nothing else: the order already had its
    // earning row. So the counter that follows the sync must stay where it was, and the one that
    // counts credits must move by one. If a pass that writes only a credit reports an earning
    // row, the counter is counting the call rather than the write.
    expect(result.chargebackCreditsWritten - beforePass.chargebackCreditsWritten).toBe(1);
    expect(result.earningRowsWritten - beforePass.earningRowsWritten).toBe(0);
    expect(result.reversalRowsWritten - beforePass.reversalRowsWritten).toBe(0);

    const rows = await chargebackRows(orderId);
    const credits = creditsOf(rows);
    expect(credits).toHaveLength(1);
    expect(credits[0].idempotencyKey).toBe(`order:${orderId}:chargeback:won`);
    expect(credits[0].entryType).toBe("chargeback_won");
    expect(credits[0].amountMinor).toBe(45000);

    const beforeSecondPass = (await chargebackRows(orderId)).map((row: { id: string }) => row.id).sort();

    const secondLogs = captureLogs();
    await repairSellerLedger();
    secondLogs.restore();
    // No assertion on `chargebackCreditsWritten`. It counts the credits this run wrote, but the
    // run is every order the pass walks, so the counter moves for another spec's order - the
    // money line measured it reaching 1 in a shared database with none of this file's data in
    // it. `toBe(0)` here passed today because of where the passes landed, not because the
    // counter cannot move. The rows below are the claim: one credit, one debit, same ids.
    //
    // `legacyChargebackDebits` is an aggregate over every order in the database, so a `toBe(0)`
    // here is a statement about the other specs' rows as much as this one's. On the shared test
    // database it read 1 the moment another spec had left a legacy debit behind (e2e run
    // 48929810716, 2026-12-12) and this case went red for a row it never created. The warning
    // carries this order's id, so its absence is the statement about this order - the same rule
    // the cases below use on the same counter.
    expect(secondLogs.text()).not.toContain(`order ${orderId} carries a chargeback debit keyed per order`);
    const after = await chargebackRows(orderId);
    expect(creditsOf(after)).toHaveLength(1);
    expect(debitsOf(after)).toHaveLength(1);
    expect(after.map((row: { id: string }) => row.id).sort()).toEqual(beforeSecondPass);
  }, 60000);

  it("counts the earning row its own sync wrote on an order that had none", async () => {
    // The arm calls the whole order sync and has no settle window - that window belongs to the
    // earning arms - so on an order with no earning row it writes one on the way to the credit.
    // The pass used to report `earningRowsWritten: 0` in the same run that wrote that row: the
    // report and the writes disagreeing about one pass, which is the only record a person has.
    const { shop } = await makeShop();
    const beforePass = await repairSellerLedger();

    const orderId = await makeOrder(shop);
    await insertLegacyDebit(shop, orderId);
    await insertDispute(orderId, "won");

    const result = await repairSellerLedger();

    // Every row of this order, not only the chargeback types: the point is that the pass wrote
    // an earning row too, and `chargebackRows` filters to the two chargeback entry types.
    const all = await prisma.ledger_entries.findMany({ where: { orderId }, orderBy: { createdAt: "asc" } });
    expect(creditsOf(await chargebackRows(orderId))).toHaveLength(1);
    expect(all.filter((row: any) => row.entryType === "sale_earning")).toHaveLength(1);
    expect(result.earningRowsWritten - beforePass.earningRowsWritten).toBe(1);
    expect(result.chargebackCreditsWritten - beforePass.chargebackCreditsWritten).toBe(1);

    // And a second pass on the same shape adds nothing, which is the reason keeping the whole
    // sync is safe at all: the order now holds its earning key and its credit key, so the sync
    // cannot credit a second earning and the arm finds the credit it wrote. Without this the
    // count above would only prove the first pass reported what it wrote, not that a repeated
    // pass leaves the seller's money where the first one put it.
    await repairSellerLedger();
    const afterSecond = await prisma.ledger_entries.findMany({ where: { orderId }, orderBy: { createdAt: "asc" } });
    expect(afterSecond.map((row: any) => row.id).sort()).toEqual(all.map((row: any) => row.id).sort());
    expect(afterSecond.filter((row: any) => row.entryType === "sale_earning")).toHaveLength(1);
    expect(creditsOf(await chargebackRows(orderId))).toHaveLength(1);
  }, 60000);

  it("counts the reversal its own sync wrote for a refund the wallet had not reversed", async () => {
    // The reversal arm skips soft-deleted orders. The chargeback arm starts from a
    // ledger debit, and its sync can still write the separate refund reversal against
    // the earning already on the ledger.
    const { shop } = await makeShop();
    const beforePass = await repairSellerLedger();

    const orderId = await makeOrder(shop, { isDeleted: true, refundStatus: "refunded", refundedMinor: 10000 });
    await insertEarning(shop, orderId);
    await insertLegacyDebit(shop, orderId);
    await insertDispute(orderId, "won");

    const result = await repairSellerLedger();

    const all = await prisma.ledger_entries.findMany({ where: { orderId }, orderBy: { createdAt: "asc" } });
    const reversals = all.filter((row: { entryType: string }) => row.entryType === "sale_reversal");
    expect(reversals).toHaveLength(1);
    // The movement's key, not the figure: the reversal amount is the wallet's arithmetic and is
    // pinned in the wallet spec. What this case is for is the counter following the row.
    expect(reversals[0].idempotencyKey).toBe(`order:${orderId}:reversal:1`);
    expect(creditsOf(await chargebackRows(orderId))).toHaveLength(1);
    expect(result.reversalRowsWritten - beforePass.reversalRowsWritten).toBe(1);
    expect(result.earningRowsWritten - beforePass.earningRowsWritten).toBe(0);
  }, 60000);

  it("writes nothing when a person already gave the money back under their own key", async () => {
    // The arm can only read the legacy key. The writer nets what the wallet holds against the
    // debit, so a manual credit is money already returned: no second credit, and no count,
    // because nothing is missing.
    const { shop } = await makeShop();
    const orderId = await makeOrder(shop);
    await insertEarning(shop, orderId);
    await insertLegacyDebit(shop, orderId);
    await insertManualCredit(shop, orderId);
    await insertDispute(orderId, "won");

    const logs = captureLogs();
    await repairSellerLedger();
    logs.restore();

    // Not counted as missing. The counter is an aggregate over the whole database, so the
    // absence of a warning naming this order is what says the arm did not report it - a
    // `toBe(0)` on the counter would pass or fail on the order the cases happen to run in.
    expect(logs.text()).not.toContain(`order ${orderId} carries a chargeback debit keyed per order`);
    const rows = await chargebackRows(orderId);
    expect(creditsOf(rows)).toHaveLength(1);
    expect(creditsOf(rows)[0].idempotencyKey).toBe(`manual:chargeback-credit:${orderId}`);
    expect(debitsOf(rows)).toHaveLength(1);
  }, 60000);

  it("writes no credit for a legacy debit whose dispute is still open, and does not count it", async () => {
    // This case used to pin the opposite: the arm returned before asking the writer and counted
    // the row, on the premise that a credit written from a legacy key would cancel a live
    // chargeback. It cannot - the writer's credit loop skips every dispute that is not won and
    // writes the legacy won key only when it is absent - so the sync is asked now, and the row is
    // not counted, because an open dispute means the bank kept part of the money and the debit
    // legitimately stands. No person is needed for it.
    const { shop } = await makeShop();
    const orderId = await makeOrder(shop, { refundStatus: "disputed" });
    await insertEarning(shop, orderId);
    await insertLegacyDebit(shop, orderId);
    await insertDispute(orderId, "open");

    const logs = captureLogs();
    await repairSellerLedger();
    logs.restore();
    expect(logs.text()).not.toContain(
      `order ${orderId} carries a chargeback debit keyed per order and its dispute is open`,
    );
    const rows = await chargebackRows(orderId);
    expect(creditsOf(rows)).toHaveLength(0);
    // The debit stands, and nothing was planned against the open dispute: no refusal either.
    expect(debitsOf(rows)).toHaveLength(1);
    expect(await refusalsFor(orderId)).toHaveLength(0);
  }, 60000);

  it("writes nothing when the order carries no dispute row, and keeps the row counted", async () => {
    // An earning row is seeded on purpose: without one the writer would refuse for its own
    // reason and the case would prove the writer, not this arm. With one, a credit can only
    // fail to appear because the arm did not ask for it.
    const { shop } = await makeShop();
    const orderId = await makeOrder(shop);
    await insertEarning(shop, orderId);
    await insertLegacyDebit(shop, orderId);

    const logs = captureLogs();
    await repairSellerLedger();
    logs.restore();
    expect(logs.text()).toContain(
      `order ${orderId} carries a chargeback debit keyed per order and no dispute row`,
    );
    const rows = await chargebackRows(orderId);
    expect(creditsOf(rows)).toHaveLength(0);
    expect(debitsOf(rows)).toHaveLength(1);
  }, 60000);

  it("keeps a legacy debit counted when the writer wrote nothing and no credit is in the wallet", async () => {
    // An order whose money never became the seller's - not delivered, so no earning is due -
    // leaves the writer's chargeback block with nothing to plan against and it writes nothing.
    // The row must stay in the counted population: a legacy debit that ends a pass with
    // neither a credit nor a count has left the only report the pass makes about it.
    const { shop } = await makeShop();
    const orderId = await makeOrder(shop, { deliveryStatus: "Pending", deliveredAt: null });
    await insertLegacyDebit(shop, orderId);
    await insertDispute(orderId, "won");

    const logs = captureLogs();
    await repairSellerLedger();
    logs.restore();

    // No credit for this order, asserted below on its rows: chargebackCreditsWritten is a
    // total over every order the pass walked, so it can rise for another spec's order. The same
    // holds for `legacyChargebackDebits`, which used to be asserted here and is a total over
    // every order in the database: this order's rows are the claim.
    expect(logs.text()).toContain(
      `order ${orderId} carries a chargeback debit keyed per order and the credit is still not written after the sync`,
    );
    const rows = await chargebackRows(orderId);
    expect(creditsOf(rows)).toHaveLength(0);
  }, 60000);

  it("writes no legacy credit when the order carries two disputes, one won and one open", async () => {
    // Two disputes are two chargebacks, and a key with no dispute in it cannot say which one the
    // debit belongs to - so the writer, asked now rather than skipped, plans no legacy credit. The
    // arm no longer decides that itself: the premise it decided on was false, because the writer's
    // own credit loop is what keeps a live chargeback safe.
    const { shop } = await makeShop();
    const orderId = await makeOrder(shop);
    await insertEarning(shop, orderId);
    await insertLegacyDebit(shop, orderId);
    await insertDispute(orderId, "won", "dp_1");
    await insertDispute(orderId, "open", "dp_2");

    const logs = captureLogs();
    await repairSellerLedger();
    logs.restore();

    // The credit is asserted absent on this order's rows below; the counters are totals over
    // the whole pass and cannot say whose order they moved for.
    // No warning and no queued record: the row is not a repair that failed, it is a debit that
    // legitimately stands while a dispute is open.
    expect(logs.text()).not.toContain(
      `order ${orderId} carries a chargeback debit keyed per order and its 2 disputes are won, open`,
    );
    const rows = await chargebackRows(orderId);
    expect(creditsOf(rows)).toHaveLength(0);
    expect(debitsOf(rows)).toHaveLength(1);
  }, 60000);

  it("credits nothing when the writer is called directly on an order with two disputes", async () => {
    // The arm is not the only caller: the card, remittance and reversal arms all call this
    // writer, and so does any other path that syncs the order. A guard that lived only in the
    // repair arm would leave the money movable by the next sync from anywhere else, so the
    // count is in the writer and this case calls it directly rather than through the pass.
    const { shop } = await makeShop();
    const orderId = await makeOrder(shop);
    await insertEarning(shop, orderId);
    await insertLegacyDebit(shop, orderId);
    await insertDispute(orderId, "lost", "dp_1");
    await insertDispute(orderId, "won", "dp_2");

    const result = await syncSellerLedgerForOrder(orderId);

    expect(result.written).not.toContain(`order:${orderId}:chargeback:won`);
    const rows = await chargebackRows(orderId);
    expect(creditsOf(rows)).toHaveLength(0);
    expect(debitsOf(rows)).toHaveLength(1);
  }, 60000);

  it("still credits the writer's direct call when the order has one won dispute", async () => {
    // The control: the same direct call does credit when the order's single dispute is won,
    // so the case above is the count of disputes and not the writer refusing everything.
    const { shop } = await makeShop();
    const orderId = await makeOrder(shop);
    await insertEarning(shop, orderId);
    await insertLegacyDebit(shop, orderId);
    await insertDispute(orderId, "won");

    const result = await syncSellerLedgerForOrder(orderId);

    expect(result.written).toContain(`order:${orderId}:chargeback:won`);
    const rows = await chargebackRows(orderId);
    expect(creditsOf(rows)).toHaveLength(1);
    expect(creditsOf(rows)[0].amountMinor).toBe(45000);
  }, 60000);

  it("writes no second credit row when the same won dispute is synced twice", async () => {
    // Every case above reads before it writes: the arm's findUnique on the credit key, and the
    // writer's own read of the order's rows. Those reads are a saving, not the guarantee. What
    // makes a second delivery write nothing is the key itself, refused by the unique index on
    // `idempotencyKey`, and `writePlanned` turns that refusal into "already"
    // (seller-ledger-write.ts:116-134).
    //
    // This is the shape that reaches it. The credit loop looks up the dispute's own debit key,
    // never the credit key, so every call plans the same won key again: the first writes it, the
    // second is refused, and one row stands.
    //
    // Measured without the index - `createIndexes` pointed at a collection that does not exist -
    // the second call inserts a second row under the same key: two credits for one chargeback,
    // and this case red on the length below. That is the guard the index is here for, and it is
    // the only case in this file that depends on it.
    const { shop } = await makeShop();
    const orderId = await makeOrder(shop);
    await insertEarning(shop, orderId);
    await insertDisputeDebit(shop, orderId, "dp_1");
    await insertDispute(orderId, "won", "dp_1");

    const first = await syncSellerLedgerForOrder(orderId);
    expect(first.written).toContain(`order:${orderId}:chargeback:dp_1:won`);

    const second = await syncSellerLedgerForOrder(orderId);
    expect(second.written).not.toContain(`order:${orderId}:chargeback:dp_1:won`);

    const rows = await chargebackRows(orderId);
    expect(creditsOf(rows)).toHaveLength(1);
    expect(creditsOf(rows)[0].idempotencyKey).toBe(`order:${orderId}:chargeback:dp_1:won`);
    expect(creditsOf(rows)[0].amountMinor).toBe(45000);
  }, 60000);
});
