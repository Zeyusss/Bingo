/**
 * The withdrawal request reads that decide how much a seller may still ask for.
 *
 * `shop-wallet-figures.ts` subtracts the shop's pending requests from what the wallet offers, and
 * `withdrawal-decide.ts` refuses a payout whose rail reference another request of the shop already
 * carries. Both filtered `withdrawal_requests.shopId` with a typed Prisma `where`; the column is
 * `@db.ObjectId`, Prisma casts every 24-hex string it is handed to an ObjectId before sending the
 * filter, and MongoDB compares types as well as values. A request holding the plain string - a hand
 * seed, a restore, a one-off script - matched neither read, and both answers are money: a request
 * the wallet cannot see is offered again, and a rival request it cannot see lets one rail reference
 * be sent twice.
 *
 * Not reachable while the switch is shut, and the body says so: the request route refuses every
 * request before this figure is spent while `currentWithdrawalsOpen()` answers closed, which is what
 * an unset admin setting answers. It becomes reachable the day somebody opens it on the dashboard.
 *
 * Only a real server can answer this: the cast is the server's, and a mock agrees with whatever the
 * code believes.
 */
import { randomBytes } from "node:crypto";
import prisma from "@packages/libs/prisma";
import { shopWalletFigures } from "../../apps/order-service/src/utils/shop-wallet-figures";
import { pendingRequestRowsFor, rivalRequestFor } from "../../apps/order-service/src/utils/withdrawal-request-rows";
import { commitWithdrawalRequest } from "../../apps/order-service/src/utils/withdrawal-commit";

const { assertTestDatabase } = require("../support/test-database");

jest.setTimeout(120000);

const id = () => randomBytes(12).toString("hex");
const DAY = 24 * 60 * 60 * 1000;
const PAST = new Date(Date.now() - 60 * DAY);

type Form = "object" | "string";
const keyed = (value: string, form: Form) => (form === "object" ? { $oid: value } : value);

const shops: string[] = [];
const requests: string[] = [];

// A document's own id, whichever form it was written in.
const idOf = (document: Record<string, any>) =>
  typeof document._id === "string" ? document._id : String(document._id?.$oid ?? "");

const insert = (collection: string, documents: Record<string, unknown>[]) =>
  (prisma as any).$runCommandRaw({ insert: collection, documents });

const freshShop = () => {
  const shopId = id();
  shops.push(shopId);
  return shopId;
};

const requestDoc = (seed: {
  shopId: string;
  form?: Form;
  amountMinor: number;
  status?: string;
  payoutReference?: string;
}) => {
  const requestId = id();
  requests.push(requestId);
  const doc: Record<string, unknown> = {
    _id: keyed(requestId, seed.form ?? "object"),
    shopId: keyed(seed.shopId, seed.form ?? "object"),
    sellerId: { $oid: id() },
    amountMinor: seed.amountMinor,
    currency: "EGP",
    status: seed.status ?? "pending",
    createdAt: { $date: PAST.toISOString() },
    requestedAt: { $date: PAST.toISOString() },
  };
  if (seed.payoutReference) {
    doc.payoutReference = seed.payoutReference;
    doc.payoutAt = { $date: PAST.toISOString() };
  }
  return doc;
};

const creditDoc = (shopId: string, amountMinor: number) => ({
  _id: { $oid: id() },
  account: "seller",
  shopId: { $oid: shopId },
  entryType: "sale_earning",
  direction: "credit",
  amountMinor,
  currency: "EGP",
  availableAt: { $date: PAST.toISOString() },
  createdAt: { $date: PAST.toISOString() },
});

describe("the withdrawal reads over both id forms", () => {
  beforeAll(() => {
    assertTestDatabase(
      process.env.MONGO_TEST_URL ?? process.env.DATABASE_URL,
      "tests/integration/seller-withdrawal-both-id-types-live.spec.ts",
    );
  });

  afterAll(async () => {
    const shopMatch = {
      $or: [{ shopId: { $in: shops.map((shop) => ({ $oid: shop })) } }, { shopId: { $in: shops } }],
    };
    await (prisma as any).$runCommandRaw({ delete: "withdrawal_requests", deletes: [{ q: shopMatch, limit: 0 }] });
    await (prisma as any).$runCommandRaw({ delete: "ledger_entries", deletes: [{ q: shopMatch, limit: 0 }] });
    await prisma.$disconnect();
  });

  it("counts the requests a shop has already made, whichever way they are keyed", async () => {
    // 5,000 of credits and 4,000 of pending requests, 3,000 of them string-keyed. The typed read
    // saw the 1,000 only and the wallet offered 4,000 where 1,000 was free.
    const shop = freshShop();
    await insert("ledger_entries", [creditDoc(shop, 5000)]);
    await insert("withdrawal_requests", [
      requestDoc({ shopId: shop, amountMinor: 1000 }),
      requestDoc({ shopId: shop, form: "string", amountMinor: 3000 }),
    ]);

    expect(await pendingRequestRowsFor(prisma, shop, ["pending", "approved"])).toHaveLength(2);
    const figures = await shopWalletFigures(shop);
    expect(figures.pendingRequestMinor).toBe(4000);
    expect(figures.availableMinor).toBe(1000);
  });

  it("finds the request that already carries the rail's reference, whichever way it is keyed", async () => {
    // The guard that stops one rail reference being sent twice. The rival here is string-keyed, so
    // the typed read answered "no rival" and the reference could go out a second time.
    const shop = freshShop();
    const [mine, rival] = [requestDoc({ shopId: shop, amountMinor: 1000, payoutReference: "PMB-1" }), requestDoc({ shopId: shop, form: "string", amountMinor: 2000, payoutReference: "PMB-1" })];
    await insert("withdrawal_requests", [mine, rival]);

    const found = await rivalRequestFor(prisma, shop, "PMB-1", idOf(mine));
    expect(found?.id).toBe(idOf(rival));
    // And a reference nobody carries answers nothing, so the case cannot pass by always finding one.
    expect(await rivalRequestFor(prisma, shop, "PMB-2", idOf(mine))).toBeNull();
  });

  it("refuses a commit whose cap a string-keyed pending request has already spent", async () => {
    // The cap is enforced inside the commit transaction, on `pendingMinorFor`. A request the read
    // cannot see is a cap that does not count it, so the commit goes through against money the
    // shop has already asked for - the one site in this cut that moves money rather than showing a
    // wrong figure. 3,000 pending against a 5,000 cap, and a new 3,000 request: refused.
    const shop = freshShop();
    await insert("withdrawal_requests", [
      requestDoc({ shopId: shop, form: "string", amountMinor: 3000 }),
    ]);

    const outcome = await commitWithdrawalRequest(
      {
        shopId: shop,
        sellerId: id(),
        amountMinor: 3000,
        currency: "EGP",
        methodId: id(),
        methodType: "vodafone",
        methodIdentifierHash: `hash-${shop}`,
        methodMasked: "•••• 5678",
        status: "pending",
        requestedAt: new Date(),
        idempotencyKey: `key-${shop}`,
      } as any,
      `key-${shop}`,
      { shopId: shop, capMinor: 5000 },
      prisma as any,
    );

    expect(outcome.ok).toBe(false);
    // And nothing was written for the key: a refusal that left the row behind would be a request
    // the seller can be paid against after being told no.
    const written = await (prisma as any).$runCommandRaw({
      find: "withdrawal_requests",
      filter: { idempotencyKey: `key-${shop}` },
    });
    expect((written.cursor.firstBatch as any[]).length).toBe(0);
  });
});
