/**
 * The wallet's figures on shops that hold both id types.
 *
 * `readShopLedger`, `heldMinorForShop`, `ledgerStartOf`, `paidDirectlyToSellerMinor` and
 * `unattributedMinorForShop` (apps/order-service/src/utils/seller-ledger-write.ts) all filtered a
 * shop's rows with a typed Prisma `where`. `orders.shopId`, `ledger_entries.shopId` and
 * `ledger_entries.orderId` are `@db.ObjectId`, and Prisma casts every 24-hex string it is handed to
 * an ObjectId before it sends the filter. MongoDB compares types as well as values, so a row
 * holding the plain string - the shape a hand seed, a restore or a one-off script writes - matched
 * none of those reads. The file next door already says the population is mixed
 * (`reservedRefundHoldMinorForShop`'s own comment: "40 refund-ish orders split 34 objectId-typed
 * and 6 string-typed"), and `scripts/check-objectid-columns.mjs` guards both columns.
 *
 * Only a real server can answer this: the cast is the server's, and a mock agrees with whatever the
 * code believes. Each case seeds one shop whose rows are keyed both ways and asserts the figure a
 * person reads, not a row count.
 *
 * The direction is measured, not assumed, and it is not one direction. A credit the ledger read
 * cannot see makes the balance smaller; a frozen order the hold cannot see makes it larger, because
 * the hold is subtracted. The three shapes below are the two single-cause cases and the realistic
 * one where both are present.
 */
import { randomBytes } from "node:crypto";
import prisma from "@packages/libs/prisma";
import {
  discountMinorForShop,
  heldMinorForShop,
  ledgerStartOf,
  paidDirectlyToSellerMinor,
  readShopLedger,
  unattributedMinorForShop,
} from "../../apps/order-service/src/utils/seller-ledger-write";
import { shopWalletFigures } from "../../apps/order-service/src/utils/shop-wallet-figures";

const { assertTestDatabase } = require("../support/test-database");

jest.setTimeout(120000);

const id = () => randomBytes(12).toString("hex");
const DAY = 24 * 60 * 60 * 1000;
const PAST = new Date(Date.now() - 60 * DAY);

type Form = "object" | "string";
const keyed = (value: string, form: Form) => (form === "object" ? { $oid: value } : value);

const shops: string[] = [];
const orderIds: string[] = [];

interface OrderSeed {
  id?: string;
  form?: Form;
  shopId: string;
  shopForm?: Form;
  total?: number;
  discountAmount?: number;
  platformFeeMinor?: number;
  fundsHeldBy?: "seller" | "platform" | null;
  frozen?: boolean;
  createdAt?: Date;
}

const orderDoc = (seed: OrderSeed) => {
  const orderId = seed.id ?? id();
  orderIds.push(orderId);
  const doc: Record<string, unknown> = {
    _id: keyed(orderId, seed.form ?? "object"),
    // `orders` is unique on (sessionId, shopId) and the index is not sparse: two orders of one shop
    // without a session are two nulls, and the database refuses the second insert. Each order gets
    // its own session here so the row this case is about is not the one that gets dropped.
    sessionId: id(),
    shopId: keyed(seed.shopId, seed.shopForm ?? "object"),
    userId: { $oid: id() },
    products: [],
    total: seed.total ?? 500,
    status: "Paid",
    paymentMethod: "Card",
    platformFeeMinor: seed.platformFeeMinor ?? 5000,
    deliveryStatus: "Delivered",
    deliveredAt: { $date: (seed.createdAt ?? PAST).toISOString() },
    isDeleted: false,
    createdAt: { $date: (seed.createdAt ?? PAST).toISOString() },
    updatedAt: { $date: (seed.createdAt ?? PAST).toISOString() },
  };
  if (seed.discountAmount !== undefined) doc.discountAmount = seed.discountAmount;
  if (seed.fundsHeldBy) doc.fundsHeldBy = seed.fundsHeldBy;
  if (seed.frozen) doc.fundsFrozenAt = { $date: PAST.toISOString() };
  return doc;
};

interface RowSeed {
  shopId: string;
  shopForm?: Form;
  orderId?: string;
  orderForm?: Form;
  entryType?: string;
  direction?: string;
  amountMinor: number;
  createdAt?: Date;
}

const rowDoc = (seed: RowSeed) => {
  const doc: Record<string, unknown> = {
    _id: { $oid: id() },
    // `ledger_entries.idempotencyKey` is required and unique, and the index is not sparse: two rows
    // without one are two nulls, so the database refuses the second insert and a shop seeded with
    // two credits holds one. The keys are per row and per run.
    idempotencyKey: `e2e-wallet-both-forms:${id()}`,
    account: "seller",
    shopId: keyed(seed.shopId, seed.shopForm ?? "object"),
    entryType: seed.entryType ?? "sale_earning",
    direction: seed.direction ?? "credit",
    amountMinor: seed.amountMinor,
    currency: "EGP",
    availableAt: { $date: (seed.createdAt ?? PAST).toISOString() },
    createdAt: { $date: (seed.createdAt ?? PAST).toISOString() },
  };
  if (seed.orderId) doc.orderId = keyed(seed.orderId, seed.orderForm ?? "object");
  return doc;
};

const insert = async (collection: string, documents: Record<string, unknown>[]) => {
  const reply: any = await (prisma as any).$runCommandRaw({ insert: collection, documents });
  // The insert command answers `ok: 1` even when it wrote fewer documents than it was handed: the
  // refusals ride beside it in `writeErrors`. Measured on a database whose indexes came from
  // `prisma db push` - two ledger rows without an `idempotencyKey`, which is unique and not sparse,
  // answer `{ n: 1, writeErrors: [{ code: 11000, ... dup key: { idempotencyKey: null } }], ok: 1 }`.
  // A fixture that read only `ok` therefore seeded one row of a two-row shop and failed on a length
  // three lines later, which says nothing about the write that was refused.
  const wrote = Number(reply?.n ?? 0);
  if (reply?.ok !== 1 || wrote !== documents.length) {
    throw new Error(
      `seeding ${collection} wrote ${wrote} of ${documents.length}: ${JSON.stringify(reply?.writeErrors ?? reply)}`,
    );
  }
  return reply;
};

// An order row goes in through here, and this is where it gets the position it starts at.
// `orders.stateVersion` is required in the schema and a default is not a write: a row seeded without
// it is one no claim can pin, because Prisma will not build a filter naming null for a required
// column, so a fixture that seeds such a row proves the wrong thing. It is written here and not in
// `orderDoc` because the insert is what the create-site guard reads.
//
// The default sits UNDER the row rather than over it: `{ stateVersion: 0, ...row }` means a seed that
// names a version keeps it, and only a seed that says nothing gets the start. The other order - the
// spread first, the field after - reads the same today and is wrong the day a case seeds an order
// that has already moved: the map would rewrite it to 0 and the case would prove the opposite of its
// own name.
const insertOrders = (documents: Record<string, unknown>[]) =>
  insert(
    "orders",
    documents.map((row) => ({ stateVersion: 0, ...row })),
  );

const freshShop = () => {
  const shopId = id();
  shops.push(shopId);
  return shopId;
};

describe("the wallet's figures over both id forms", () => {
  beforeAll(() => {
    assertTestDatabase(
      process.env.MONGO_TEST_URL ?? process.env.DATABASE_URL,
      "tests/integration/seller-wallet-both-id-types-live.spec.ts",
    );
  });

  afterAll(async () => {
    const shopMatch = {
      $or: [
        { shopId: { $in: shops.map((shop) => ({ $oid: shop })) } },
        { shopId: { $in: shops } },
      ],
    };
    await (prisma as any).$runCommandRaw({ delete: "ledger_entries", deletes: [{ q: shopMatch, limit: 0 }] });
    await (prisma as any).$runCommandRaw({
      delete: "orders",
      deletes: [
        {
          q: {
            $or: [
              { _id: { $in: orderIds.map((value) => ({ $oid: value })) } },
              { _id: { $in: orderIds } },
            ],
          },
          limit: 0,
        },
      ],
    });
    await prisma.$disconnect();
  });

  it("reads a shop's whole ledger, and the balance is the rows' own sum", async () => {
    // Both rows are the shop's; one is keyed the way the app writes it and one the way a restore
    // does. The typed read saw the first only, so the balance was the balance of half a shop.
    const shop = freshShop();
    const first = id();
    const second = id();
    await insertOrders([
      orderDoc({ id: first, shopId: shop, fundsHeldBy: "platform" }),
      orderDoc({ id: second, shopId: shop, shopForm: "string", form: "string", fundsHeldBy: "platform" }),
    ]);
    await insert("ledger_entries", [
      rowDoc({ shopId: shop, orderId: first, amountMinor: 1000 }),
      rowDoc({ shopId: shop, shopForm: "string", orderId: second, orderForm: "string", amountMinor: 2000 }),
    ]);

    const rows = await readShopLedger(shop);
    expect(rows).toHaveLength(2);
    expect(rows.reduce((sum, row) => sum + Number(row.amountMinor), 0)).toBe(3000);
    expect((await shopWalletFigures(shop)).availableMinor).toBe(3000);
    await expect(heldMinorForShop(shop)).resolves.toBe(0);
  });

  it("holds a frozen order whose own id is stored as a string", async () => {
    // The hold is subtracted from what a seller may withdraw, so an order it cannot see is money
    // the wallet offers to pay out while a case is holding it. Here the order is string-keyed and
    // its credit is not, which is the shape where the hold is short and the ledger is not.
    const shop = freshShop();
    const visible = id();
    const frozen = id();
    await insertOrders([
      orderDoc({ id: visible, shopId: shop, fundsHeldBy: "platform" }),
      orderDoc({ id: frozen, form: "string", shopForm: "string", shopId: shop, fundsHeldBy: "platform", frozen: true }),
    ]);
    await insert("ledger_entries", [
      rowDoc({ shopId: shop, orderId: visible, amountMinor: 3000 }),
      rowDoc({ shopId: shop, orderId: frozen, orderForm: "string", amountMinor: 2000 }),
      // The hold's ledger lookup filters the shop as well as joining on the order, and that match
      // has its own two arms. A credit under the frozen order whose own shopId is the plain string
      // is what a restore leaves behind: a match that kept only the ObjectId arm would drop this
      // row and report a hold 500 short, which is money the wallet would offer to pay out.
      rowDoc({ shopId: shop, shopForm: "string", orderId: frozen, orderForm: "string", amountMinor: 500 }),
    ]);

    // 3,000 + 2,000 + 500 of credits, less the 2,500 the case holds.
    expect((await shopWalletFigures(shop)).availableMinor).toBe(3000);
    await expect(heldMinorForShop(shop)).resolves.toBe(2500);
  });

  it("reads both forms in the realistic shop, where the two errors do not cancel", async () => {
    // Every shape at once: a credit only the raw ledger read sees, a frozen order only the raw
    // hold sees, and a coupon row keyed the way a restore writes it. The measured answer is below
    // in the assertions; the two single-cause cases above are what say which way each moves.
    const shop = freshShop();
    const plain = id();
    const stringCreditOrder = id();
    const frozen = id();
    const couponOrder = id();
    await insertOrders([
      orderDoc({ id: plain, shopId: shop, fundsHeldBy: "platform" }),
      orderDoc({ id: stringCreditOrder, form: "string", shopForm: "string", shopId: shop, fundsHeldBy: "platform" }),
      orderDoc({ id: frozen, form: "string", shopForm: "string", shopId: shop, fundsHeldBy: "platform", frozen: true }),
      orderDoc({
        id: couponOrder,
        form: "string",
        shopForm: "string",
        shopId: shop,
        total: 100,
        discountAmount: 10,
        platformFeeMinor: 1000,
        fundsHeldBy: "platform",
      }),
    ]);
    await insert("ledger_entries", [
      rowDoc({ shopId: shop, orderId: plain, amountMinor: 3000 }),
      rowDoc({ shopId: shop, shopForm: "string", orderId: stringCreditOrder, orderForm: "string", amountMinor: 500 }),
      rowDoc({ shopId: shop, orderId: frozen, orderForm: "string", amountMinor: 2000 }),
      rowDoc({ shopId: shop, shopForm: "string", orderId: couponOrder, orderForm: "string", amountMinor: 4000 }),
    ]);

    // 3,000 + 500 + 2,000 + 4,000 of credits, less the 2,000 the case holds.
    expect((await shopWalletFigures(shop)).availableMinor).toBe(7500);
    await expect(heldMinorForShop(shop)).resolves.toBe(2000);
    // And the coupon line over the same shop: 10.00 off a 100.00 order the seller kept whole.
    await expect(discountMinorForShop(shop)).resolves.toBe(1000);
  });

  it("dates the ledger from its oldest row whichever way that row is keyed", async () => {
    // The bound is the start of two other figures, so a row this read cannot see moves the window
    // forward and orders that were in scope fall out of it.
    const shop = freshShop();
    const older = new Date(Date.now() - 90 * DAY);
    const newer = new Date(Date.now() - 10 * DAY);
    const first = id();
    const second = id();
    await insert("ledger_entries", [
      rowDoc({ shopId: shop, shopForm: "string", orderId: first, orderForm: "string", amountMinor: 1000, createdAt: older }),
      rowDoc({ shopId: shop, orderId: second, amountMinor: 1000, createdAt: newer }),
    ]);

    expect((await ledgerStartOf(shop))?.toISOString()).toBe(older.toISOString());
  });

  it("counts the money paid straight to the seller on an order keyed either way", async () => {
    // Compared against a shop with one such order rather than asserted as a number: the figure is
    // `sellerEarningMinorOf`'s answer, and doubling the population must double it.
    const single = freshShop();
    const both = freshShop();
    // One id per document: a raw insert reports a duplicate `_id` in `writeErrors` rather than
    // throwing, so reusing one would leave the second shop empty and the case would compare a
    // figure against nothing.
    await insertOrders([
      orderDoc({ shopId: single, fundsHeldBy: "seller" }),
      orderDoc({ shopId: both, fundsHeldBy: "seller" }),
      orderDoc({ form: "string", shopForm: "string", shopId: both, fundsHeldBy: "seller" }),
    ]);

    const one = await paidDirectlyToSellerMinor(single);
    expect(one).toBeGreaterThan(0);
    await expect(paidDirectlyToSellerMinor(both)).resolves.toBe(one * 2);
  });

  it("counts the money it cannot place on an order keyed either way", async () => {
    // Same comparison: the unattributed figure is bounded by the ledger's start, so both shops get
    // a row to bound it and the population is the only thing that differs.
    const single = freshShop();
    const both = freshShop();
    for (const shop of [single, both]) {
      await insert("ledger_entries", [rowDoc({ shopId: shop, orderId: id(), amountMinor: 1000 })]);
    }
    await insertOrders([
      orderDoc({ shopId: single }),
      orderDoc({ shopId: both }),
      orderDoc({ form: "string", shopForm: "string", shopId: both }),
    ]);

    const one = await unattributedMinorForShop(single);
    expect(one.count).toBe(1);
    const doubled = await unattributedMinorForShop(both);
    expect(doubled.count).toBe(2);
    expect(doubled.minor).toBe(one.minor * 2);
  });
});
