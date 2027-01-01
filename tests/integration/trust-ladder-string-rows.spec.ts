/**
 * The trust ladder's two counts, against a real MongoDB.
 *
 * `orders.shopId` and `order_cases.shopId` are `@db.ObjectId` columns that live rows hold as plain
 * strings too - a hand seed, a restore, a one-off script. A typed Prisma filter casts every 24-hex
 * string to an ObjectId before it is sent, so a typed read is blind to exactly those rows. That
 * blindness is not neutral here: a shop whose CASES are invisible has a clean rate by construction
 * and is promoted to the fast rung on a record nobody looked at, which shortens the hold on its
 * money by twelve days.
 *
 * A mock cannot measure this. The whole question is what the database does with the two id forms, so
 * the case seeds a shop whose rows are strings and asks the real reader. The promotion case is the
 * one that matters: the shop is one delivered order short of the fast rung under a typed read and
 * exactly at it under the raw both-forms read, so a regression to a typed filter moves the seller's
 * rung and nothing else in the fixture changes.
 *
 * Needs a replica set:
 *   MONGO_TEST_URL='mongodb://localhost:27017/bingo_test?replicaSet=rs0&directConnection=true' npm run test:integration
 */
const { assertTestDatabase } = require("../support/test-database");

const url = process.env.MONGO_TEST_URL ?? "";

let prisma: any;
let trustFactsForShop: (shopId: string) => Promise<any>;
let releaseTermsForShop: (shopId: string) => Promise<any>;
let storefrontTrustForShop: (shopId: string) => Promise<any>;

const hexId = () =>
  Array.from({ length: 24 }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");

const DAY = 24 * 60 * 60 * 1000;

const insert = async (collection: string, document: Record<string, unknown>) => {
  const res: any = await prisma.$runCommandRaw({ insert: collection, documents: [document] });
  if (res.n !== 1) throw new Error(`insert into ${collection} failed: ${JSON.stringify(res)}`);
};

/** A seller old enough for the fast rung, and a shop under them. */
const makeShop = async (accountAgeDays = 400) => {
  const seller = hexId();
  const shop = hexId();
  const createdAt = new Date(Date.now() - accountAgeDays * DAY);
  await insert("sellers", {
    _id: { $oid: seller },
    name: "Trust Ladder Spec Seller",
    email: `trust-${seller}@example.test`,
    phone_number: `+2001${seller.slice(0, 8)}`,
    country: "EG",
    password: "x",
    createdAt: { $date: createdAt.toISOString() },
    updatedAt: { $date: createdAt.toISOString() },
  });
  await insert("shops", {
    _id: { $oid: shop },
    name: `Trust Spec Shop ${shop.slice(0, 6)}`,
    slug: `trust-spec-${shop}`,
    category: [],
    address: "Cairo",
    socialLinks: [],
    sellerId: { $oid: seller },
    createdAt: { $date: createdAt.toISOString() },
    updatedAt: { $date: createdAt.toISOString() },
  });
  return { sellerId: seller, shopId: shop };
};

/**
 * A delivered order for a shop, with its id in whichever form the case is about.
 *
 * `idForm: "string"` is the row a hand seed or a restore leaves behind, and it is the row a typed
 * filter cannot see.
 */
const makeDeliveredOrder = async (
  shopId: string,
  options: { idForm?: "object" | "string"; deliveredDaysAgo?: number } = {},
) => {
  const id = hexId();
  const delivered = new Date(Date.now() - (options.deliveredDaysAgo ?? 5) * DAY);
  const sold = new Date(delivered.getTime() - 2 * DAY);
  await insert("orders", {
    _id: { $oid: id },
    stateVersion: 0,
    shopId: options.idForm === "string" ? shopId : { $oid: shopId },
    userId: { $oid: hexId() },
    products: [],
    total: 500,
    status: "Paid",
    paymentMethod: "Card",
    platformFeeMinor: 5000,
    deliveryStatus: "Delivered",
    isDeleted: false,
    fundsHeldBy: "platform",
    createdAt: { $date: sold.toISOString() },
    deliveredAt: { $date: delivered.toISOString() },
    updatedAt: { $date: delivered.toISOString() },
  });
  return id;
};

/** A case opened against a shop, in whichever id form the case is about. */
const makeCase = async (shopId: string, options: { idForm?: "object" | "string" } = {}) => {
  const opened = new Date(Date.now() - 3 * DAY);
  await insert("order_cases", {
    _id: { $oid: hexId() },
    orderId: { $oid: hexId() },
    shopId: options.idForm === "string" ? shopId : { $oid: shopId },
    buyerId: { $oid: hexId() },
    status: "open",
    reason: "not_received",
    openedAt: { $date: opened.toISOString() },
    updatedAt: { $date: opened.toISOString() },
  });
};

beforeAll(async () => {
  assertTestDatabase(url, "tests/integration/trust-ladder-string-rows.spec.ts");
  if (!/replicaSet|mongodb\+srv/.test(url)) {
    throw new Error(
      "test:integration needs MONGO_TEST_URL pointing at a replica set, for example " +
        "'mongodb://localhost:27017/bingo_test?replicaSet=rs0&directConnection=true'.",
    );
  }
  process.env.DATABASE_URL = url;
  prisma = require("@packages/libs/prisma").default;
  const trust = require("@packages/libs/seller-trust");
  trustFactsForShop = trust.trustFactsForShop;
  releaseTermsForShop = trust.releaseTermsForShop;
  storefrontTrustForShop = trust.storefrontTrustForShop;
});

afterAll(async () => {
  if (prisma) await prisma.$disconnect();
});

describe("a shop whose rows are strings", () => {
  it("counts a delivered order the typed filter cannot see, and that order is what promotes it", async () => {
    // Nineteen typed rows and one string row: nineteen is one short of the fast rung's twenty, and
    // twenty is exactly it. A read that filters on the ObjectId sees nineteen and leaves the seller
    // on the slow rung for twelve more days.
    const { shopId } = await makeShop();
    for (let i = 0; i < 19; i += 1) await makeDeliveredOrder(shopId);
    await makeDeliveredOrder(shopId, { idForm: "string" });

    const facts = await trustFactsForShop(shopId);

    expect(facts.deliveredOrders).toBe(20);
    expect((await releaseTermsForShop(shopId)).rung).toBe("established");
    // And the storefront's line is published from the same read, so the two cannot disagree.
    const trust = await storefrontTrustForShop(shopId);
    expect(trust.publish).toBe(true);
    expect(trust.deliveredOrders).toBe(20);
    expect(trust.resolvedWithoutCaseBps).toBe(10_000);
  });

  it("counts a case stored as a string, so a shop cannot be promoted on cases nobody read", async () => {
    // Twenty delivered orders - enough volume, an old enough account - and one case. The case is a
    // string row: invisible to a typed filter, which leaves the rate at zero and the seller on the
    // fast rung. One case in twenty is five per cent, over the three per cent ceiling.
    const { shopId } = await makeShop();
    for (let i = 0; i < 20; i += 1) await makeDeliveredOrder(shopId);
    await makeCase(shopId, { idForm: "string" });

    const facts = await trustFactsForShop(shopId);

    expect(facts.casesInWindow).toBe(1);
    expect(facts.caseRateBps).toBe(500);
    expect((await releaseTermsForShop(shopId)).rung).toBe("new");
    // The seller is told what is missing, in the words the screen prints.
    expect((await releaseTermsForShop(shopId)).shortfall.join(" ")).toContain("case rate");
  });

  it("counts both id forms of a case, not whichever one the first match found", async () => {
    // Two cases, one written each way. A reader that matched only the string form would see one, and
    // one case in twenty is under the ceiling - so this case is what says both arms are read.
    const { shopId } = await makeShop();
    for (let i = 0; i < 20; i += 1) await makeDeliveredOrder(shopId);
    await makeCase(shopId);
    await makeCase(shopId, { idForm: "string" });

    const facts = await trustFactsForShop(shopId);

    expect(facts.casesInWindow).toBe(2);
    expect(facts.caseRateBps).toBe(1000);
  });

  it("dates the release at the later of the sale clock and the delivery floor, on a real row", async () => {
    // Sold two days before the delivery and delivered five days ago: fourteen days from the sale is
    // twelve days from now, and three days after the delivery was two days ago. The sale clock wins,
    // which is the whole point of counting from the sale rather than from the delivery.
    const { shopId } = await makeShop();
    const orderId = await makeDeliveredOrder(shopId);

    const terms = await releaseTermsForShop(shopId);
    const order = await prisma.orders.findUnique({ where: { id: orderId } });
    const { releaseAtOf } = require("@packages/utils/seller-ledger");
    const releaseAt = releaseAtOf(order, {
      waitDays: terms.days,
      bufferDays: terms.thresholds.releaseBufferDays,
    });

    expect(terms.rung).toBe("new");
    const saleClock = new Date(order.createdAt.getTime() + terms.days * DAY);
    expect(releaseAt).toEqual(saleClock);
    expect(releaseAt.getTime()).toBeGreaterThan(
      new Date(order.deliveredAt.getTime() + terms.thresholds.releaseBufferDays * DAY).getTime(),
    );
  });
});
