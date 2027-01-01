/**
 * The population the seller's coupon line is computed over, on shops that hold both id types.
 *
 * `discountMinorForShop` (apps/order-service/src/utils/seller-ledger-write.ts) reads a shop's
 * earning ledger rows and then the orders those rows point at. Both columns it filtered on are
 * `@db.ObjectId` (`ledger_entries.shopId`, `ledger_entries.orderId`, `orders.id`), and Prisma
 * casts every 24-hex string it is handed to an ObjectId before it sends the filter. MongoDB
 * compares types as well as values, so a row holding the plain string - the shape a hand seed, a
 * restore or a one-off script writes - matched neither read. The coupon line was then computed
 * correctly over the wrong population: a seller's wallet showing less discount than the shop
 * gave, in the direction nobody can see.
 *
 * The sibling `reservedRefundHoldMinorForShop` in the same file goes to a raw pipeline for this
 * reason and says so in its own comment. This case asks the same question of the coupon read, and
 * only a real server can answer it: the cast is the server's, and a mock agrees with whatever the
 * code believes. Four shops, each with a known number of earning orders and a known coupon.
 *
 * Measured before the fix, on Prisma 6.10.1 against a real single-node `rs0` replica set: shop 1
 * (all ObjectId) 2 of 2, shop 2 (orders stored as plain strings) 0 of 2, shop 3 (ledger rows
 * keyed by a string shopId) 0 of 1, shop 4 (both forms in both collections) 1 of 3.
 */
import { randomBytes } from "node:crypto";
import prisma from "@packages/libs/prisma";
import { discountMinorForShop } from "../../apps/order-service/src/utils/seller-ledger-write";

const { assertTestDatabase } = require("../support/test-database");

jest.setTimeout(120000);

const id = () => randomBytes(12).toString("hex");

// The literals `discountMinorForShop` filters with: SELLER_LEDGER_ACCOUNT and SELLER_ENTRY.earning.
const SELLER_ACCOUNT = "seller";
const EARNING = "sale_earning";

// Every fixture order is 100.00 with 10.00 off, and nothing refunded, so the seller kept the whole
// order and carries the whole coupon: 10.00 in piastres, per earning order.
const ORDER_TOTAL = 100;
const ORDER_DISCOUNT = 10;
const COUPON_MINOR_PER_ORDER = ORDER_DISCOUNT * 100;

type Form = "object" | "string";

interface Shop {
  name: string;
  shopId: string;
  /** Each entry is one earning order and the form its own `_id` was stored in. */
  orders: Form[];
  /** Each entry is one earning ledger row: the form of its `shopId`, and of its `orderId`. */
  ledger: Array<{ shop: Form; order: Form }>;
  /** The form the shop's own `shopId` is written in on its orders. Defaults to the app's. */
  orderShopForm?: Form;
  /** The number of earning orders the coupon line must see. */
  expected: number;
}

describe("the orders the coupon line is computed over", () => {
  const shops: Shop[] = [
    {
      name: "all ObjectId - the form the app writes today",
      shopId: id(),
      orders: ["object", "object"],
      ledger: [{ shop: "object", order: "object" }, { shop: "object", order: "object" }],
      expected: 2,
    },
    {
      name: "ledger rows ObjectId, orders stored as plain strings",
      shopId: id(),
      orders: ["string", "string"],
      ledger: [{ shop: "object", order: "string" }, { shop: "object", order: "string" }],
      expected: 2,
    },
    {
      name: "ledger rows keyed by a string shopId",
      shopId: id(),
      orders: ["object"],
      ledger: [{ shop: "string", order: "object" }],
      expected: 1,
    },
    {
      name: "one shop, both forms in both collections",
      shopId: id(),
      orders: ["object", "string", "object"],
      ledger: [
        { shop: "object", order: "object" },
        { shop: "object", order: "string" },
        { shop: "string", order: "object" },
      ],
      expected: 3,
    },
    {
      // The shop's own `shopId` on the order, not the order's id: the coupon read matches the
      // orders on it before it joins the ledger, so a shop whose orders a restore keyed by the
      // plain string is a population this figure has to see. Nothing else in the file writes one.
      name: "orders whose own shopId is the plain string",
      shopId: id(),
      orders: ["object", "object"],
      ledger: [
        { shop: "object", order: "object" },
        { shop: "object", order: "object" },
      ],
      expected: 2,
      orderShopForm: "string",
    },
  ];

  const orderIds: Record<string, string[]> = {};

  beforeAll(async () => {
    assertTestDatabase(
      process.env.MONGO_TEST_URL ?? process.env.DATABASE_URL,
      "tests/integration/seller-ledger-discount-both-id-types-live.spec.ts",
    );

    for (const shop of shops) {
      orderIds[shop.shopId] = [];
      const orderDocs: any[] = [];
      const ledgerDocs: any[] = [];

      shop.orders.forEach((form) => {
        const orderId = id();
        orderIds[shop.shopId].push(orderId);
        orderDocs.push({
          _id: form === "object" ? { $oid: orderId } : orderId,
          // `orders` is unique on (sessionId, shopId) and the index is not sparse, so two orders of
          // one shop without a session are two nulls and the second insert is refused.
          sessionId: id(),
          shopId: shop.orderShopForm === "string" ? shop.shopId : { $oid: shop.shopId },
          userId: { $oid: id() },
          total: ORDER_TOTAL,
          discountAmount: ORDER_DISCOUNT,
          refundedMinor: 0,
          status: "Delivered",
          isDeleted: false,
        });
      });

      shop.ledger.forEach((row, i) => {
        const orderId = orderIds[shop.shopId][i];
        ledgerDocs.push({
          _id: { $oid: id() },
          // `ledger_entries.idempotencyKey` is required and unique, and the index is not sparse:
          // without one every row of this shop is a null and only the first insert survives.
          idempotencyKey: `e2e-discount-both-forms:${id()}`,
          account: SELLER_ACCOUNT,
          entryType: EARNING,
          shopId: row.shop === "object" ? { $oid: shop.shopId } : shop.shopId,
          orderId: row.order === "object" ? { $oid: orderId } : orderId,
        });
      });

      // Written through the raw command: the typed client casts every id it is given, so a row
      // holding a plain string cannot be produced by it - which is the whole shape under test.
      // Every order row gets the position it starts at: `orders.stateVersion` is required in the
      // schema and a default is not a write, so a row seeded without it is one no claim can pin.
      // The default sits under the row, so a seed that names a version keeps it - the other order
      // would rewrite a moved row to 0 and a case about one would prove the opposite of its name.
      const wroteOrders: any = await (prisma as any).$runCommandRaw({
        insert: "orders",
        documents: orderDocs.map((row: any) => ({ stateVersion: 0, ...row })),
      });
      // The insert command answers `ok: 1` even when it wrote fewer documents than it was handed -
      // the refusals sit in `writeErrors` - so the reply is compared against what was handed in.
      if (wroteOrders?.ok !== 1 || Number(wroteOrders?.n ?? 0) !== orderDocs.length) {
        throw new Error(
          `seeding orders wrote ${wroteOrders?.n ?? 0} of ${orderDocs.length}: ${JSON.stringify(wroteOrders?.writeErrors ?? wroteOrders)}`,
        );
      }
      const wroteLedger: any = await (prisma as any).$runCommandRaw({
        insert: "ledger_entries",
        documents: ledgerDocs,
      });
      if (wroteLedger?.ok !== 1 || Number(wroteLedger?.n ?? 0) !== ledgerDocs.length) {
        throw new Error(
          `seeding ledger rows wrote ${wroteLedger?.n ?? 0} of ${ledgerDocs.length}: ${JSON.stringify(wroteLedger?.writeErrors ?? wroteLedger)}`,
        );
      }
    }
  });

  afterAll(async () => {
    const allOrderIds = Object.values(orderIds).flat();
    await (prisma as any).$runCommandRaw({
      delete: "ledger_entries",
      deletes: [
        {
          q: {
            $or: [
              { shopId: { $in: shops.map((s) => ({ $oid: s.shopId })) } },
              { shopId: { $in: shops.map((s) => s.shopId) } },
            ],
          },
          limit: 0,
        },
      ],
    });
    await (prisma as any).$runCommandRaw({
      delete: "orders",
      deletes: [
        {
          q: { _id: { $in: [...allOrderIds.map((v) => ({ $oid: v })), ...allOrderIds] } },
          limit: 0,
        },
      ],
    });
    await prisma.$disconnect();
  });

  it.each(shops.map((shop) => [shop.name, shop] as const))(
    "counts the shop's whole coupon: %s",
    async (_name, shop) => {
      // The figure the wallet prints, not a count of rows: a read that misses half the shop
      // prints a smaller coupon cost, and that is the defect.
      expect(await discountMinorForShop(shop.shopId)).toBe(shop.expected * COUPON_MINOR_PER_ORDER);
    },
  );
});
