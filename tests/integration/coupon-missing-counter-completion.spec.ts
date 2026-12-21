/**
 * A buyer whose coupon row has no usedCount, completing the order against a real
 * MongoDB replica set.
 *
 * Why: the code that asks whether the counter is missing runs inside the claim
 * transaction, and it used to ask with the `count` command, which MongoDB refuses
 * there (error 263, OperationNotSupportedInTransaction). The bare catch around it
 * answered "the counter is present", so the completion refused a legitimate buyer
 * with the cap error - "can no longer be applied ... (cap)" - which blames another
 * checkout for a row that predates the column.
 *
 * The first case is the repair: the row gets its counter, the use is counted, the
 * discount is honoured, and there is nothing left to log. It fails on the code
 * before the fix, with that cap error and the order left pending.
 *
 * Needs a replica set:
 *   npm run test:integration:mongo -- tests/integration/coupon-missing-counter-completion.spec.ts
 */
import { Prisma, PrismaClient } from "@prisma/client";
const { assertTestDatabase } = require("../support/test-database");

const url = process.env.MONGO_TEST_URL ?? "";

let prisma: PrismaClient;
let completeOrders: any;

const hexId = () =>
  Array.from({ length: 24 }, () => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");

beforeAll(async () => {
  assertTestDatabase(process.env.MONGO_TEST_URL ?? process.env.DATABASE_URL, "tests/integration/coupon-missing-counter-completion.spec.ts");
  if (!/replicaSet|mongodb\+srv/.test(url)) {
    throw new Error(
      "test:integration needs MONGO_TEST_URL pointing at a replica set; npm run test:integration:mongo starts one",
    );
  }
  process.env.DATABASE_URL = url;
  prisma = require("@packages/libs/prisma").default as PrismaClient;
  ({ completeOrders } = require("../../apps/order-service/src/controllers/order/shared"));
});

afterAll(async () => {
  await prisma?.$disconnect();
});

const empty = async (collection: string) => {
  await prisma.$runCommandRaw({ delete: collection, deletes: [{ q: {}, limit: 0 }] });
};

beforeEach(async () => {
  for (const collection of [
    "orders",
    "order_items",
    "products",
    "shops",
    "users",
    "sellers",
    "discount_codes",
    "coupon_redemptions",
    "coupon_claims",
    "coupon_user_usage",
    "notifications",
    "cart_items",
    "refund_obligations",
    "stock_reservations",
  ]) {
    await empty(collection);
  }
});

type Seeded = { userIds: string[]; couponId: string; orderIds: string[]; productIds: string[] };

// One shop, one buyer, one product, one coupon with no usedCount key at all - the
// row a database written before the column existed still has - and one order per id.
const seed = async (orderCount: number): Promise<Seeded> => {
  const sellerId = hexId();
  const shopId = hexId();
  const productIds = Array.from({ length: orderCount }, () => hexId());
  const userIds = Array.from({ length: orderCount }, () => hexId());
  const couponId = hexId();
  const orderIds = Array.from({ length: orderCount }, () => hexId());

  await prisma.$runCommandRaw({
    insert: "discount_codes",
    documents: [
      {
        _id: { $oid: couponId },
        public_name: "Legacy 10",
        discountType: "percentage",
        discountValue: 10,
        discountCode: "LEGACY10",
        sellerId: { $oid: sellerId },
        maxUses: 5,
        createdAt: { $date: "2020-01-01T00:00:00Z" },
        updatedAt: { $date: "2020-01-01T00:00:00Z" },
      } as Prisma.InputJsonObject,
    ],
  });

  await prisma.sellers.create({
    data: {
      id: sellerId,
      name: "Seller",
      email: "seller@example.com",
      phone_number: "+201000000097",
      country: "EG",
      password: "x",
    } as any,
  });
  await prisma.shops.create({
    data: {
      id: shopId,
      name: "shop",
      slug: "shop",
      category: [],
      address: "Cairo",
      socialLinks: [],
      sellerId,
      // The guard refuses a create that leaves the column to the schema default, and this
      // fixture is one of the sites it caught: name it the way the app's own writers do.
      isDeleted: false,
    } as any,
  });
  // One buyer per order. Two completions for the same buyer share the allowance and
  // analytics documents, and those writes serialize them before the coupon is ever
  // reached - which is the whole thing this case is trying to avoid.
  for (const [index, userId] of userIds.entries()) {
    await prisma.users.create({
      data: {
        id: userId,
        name: `Buyer ${index}`,
        email: `buyer${index}@example.com`,
        password: "x",
        isDeleted: false,
      } as any,
    });
  }
  for (const productId of productIds) {
    await prisma.products.create({
        data: {
          id: productId,
        shopId,
        title: "thing",
        slug: "thing",
        category: "cat",
        subCategory: "sub",
        short_description: "short",
        detailed_description: "long",
        tags: [],
        colors: [],
        sizes: [],
          stock: 5,
        regular_price: 100,
        custom_properties: {},
        discount_codes: [],
        totalSales: 0,
        // Same as the shop above: the guard refuses the omission, so the fixture names it.
        isDeleted: false,
      } as any,
    });
  }

  for (const [index, orderId] of orderIds.entries()) {
    await prisma.orders.create({
      data: {
        id: orderId,
        userId: userIds[index],
        shopId,
        products: [],
        status: "pending_payment",
        total: 90,
        discountAmount: 10,
        couponCode: "LEGACY10",
        paymentIntentId: `pi_legacy_${index}`,
        paymentMethod: "Credit Card",
        isDeleted: false,
        sessionId: null,
      } as any,
    });
    await prisma.order_items.create({
      data: { id: hexId(), orderId, productId: productIds[index], quantity: 1, price: 100 } as any,
    });
  }

  return { userIds, couponId, orderIds, productIds };
};

const orderFor = (seeded: Seeded, orderId: string, index: number) => ({
  id: orderId,
  userId: seeded.userIds[index],
  status: "pending_payment",
  total: 90,
  discountAmount: 10,
  couponCode: "LEGACY10",
  paymentIntentId: `pi_legacy_${index}`,
  paymentMethod: "Credit Card",
  sessionId: null,
  items: [{ productId: seeded.productIds[index], quantity: 1, price: 100, selectedOptions: {} }],
});

const couponRow = async (couponId: string) => {
  const res: any = await prisma.$runCommandRaw({
    find: "discount_codes",
    filter: { _id: { $oid: couponId } },
  });
  return res?.cursor?.firstBatch?.[0];
};

const orderRow = async (orderId: string) => {
  const res: any = await prisma.$runCommandRaw({
    find: "orders",
    filter: { _id: { $oid: orderId } },
  });
  return res?.cursor?.firstBatch?.[0];
};

const redemptions = async (orderId: string) => {
  const res: any = await prisma.$runCommandRaw({
    find: "coupon_redemptions",
    filter: { orderId: { $oid: orderId } },
  });
  return res?.cursor?.firstBatch ?? [];
};

// The logger reports over console.log once its send fails, which is a tick later.
const captureLogs = () => {
  const lines: string[] = [];
  const push = (...args: any[]) => {
    lines.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
  };
  const logSpy = jest.spyOn(console, "log").mockImplementation(push);
  const errorSpy = jest.spyOn(console, "error").mockImplementation(push);
  return {
    lines,
    restore: () => {
      logSpy.mockRestore();
      errorSpy.mockRestore();
    },
  };
};

const complete = (order: any, userId: string) =>
  completeOrders(
    [order],
    { id: userId, name: "Buyer", email: "buyer@example.com" },
    { status: "Paid", paymentIntentId: order.paymentIntentId } as any,
    "Credit Card",
  );

const describeError = (e: any) =>
  `${e?.constructor?.name}: ${String(e?.message ?? e).replace(/\s+/g, " ")}`;

it("repairs the missing counter instead of refusing the buyer", async () => {
  const seeded = await seed(1);
  const [orderId] = seeded.orderIds;
  const logs = captureLogs();

  let rejection: string | null = null;
  try {
    await complete(orderFor(seeded, orderId, 0), seeded.userIds[0]);
  } catch (error) {
    rejection = describeError(error);
  }
  await new Promise((resolve) => setTimeout(resolve, 50));
  logs.restore();

  const order = await orderRow(orderId);
  const coupon = await couponRow(seeded.couponId);
  const rows = await redemptions(orderId);

  process.stdout.write(
    `MEASURED repair: rejection=${JSON.stringify(rejection)} order=${JSON.stringify(order?.status)} counter=${JSON.stringify(coupon?.usedCount)} redemptions=${rows.length}\n`,
  );

  // The buyer is served, and the row is left in the state the rest of the code
  // assumes: a counter, and the redemption that justifies it.
  expect(rejection).toBeNull();
  expect(order?.status).toBe("Paid");
  expect(order?.total).toBe(90);
  expect(coupon?.usedCount).toBe(1);
  expect(rows).toHaveLength(1);

  // Nothing to log, because there is no longer anything wrong with the row. This is
  // the assertion that says "repaired" rather than "refused politely": the data
  // error line is what the old path produced.
  expect(logs.lines.join("\n")).not.toContain("has no usedCount on its row");
});

it("does not double-count or mis-repair when two completions meet on the absent row", async () => {
  const seeded = await seed(2);
  const [first, second] = seeded.orderIds;
  const logs = captureLogs();

  // The repair's own answer is the write evidence. The end state cannot tell the
  // routes apart: takeFirstCouponUse writes an absolute number counted from the rows,
  // so a second writer that runs after the first commits computes the right figure
  // even with the filter loosened. What can tell them apart is how many writers the
  // filter let modify the document, so that is what is recorded here.
  const couponData = require("../../apps/order-service/src/utils/coupon-data");
  const realRepair = couponData.takeFirstCouponUse;
  const repairs: string[] = [];
  // A rendezvous, so the two completions genuinely contend on the absent row: the
  // first to reach the repair waits until the second has passed the absence question
  // too, and only then do they write. Without it the second one reads the counter the
  // first has already committed, takes the compare-and-set path, and the filter that
  // makes exactly one writer win is never exercised.
  let arrived = 0;
  let releaseSecond: () => void = () => {};
  const firstSettled = new Promise<void>((resolve) => {
    releaseSecond = resolve;
  });
  // The spy's implementation is written with its real parameters and then asserted into
  // the spy's own shape: jest types a spied function as (...args: unknown[]) => any, and
  // an annotated callback is not assignable to that without the cast. The parameters are
  // kept because the body reads them.
  const repairSpy = jest
    .spyOn(couponData, "takeFirstCouponUse")
    .mockImplementation((async (client: any, couponId: string) => {
      arrived += 1;
      if (arrived === 2) {
        // The second writer waits here until the first completion has committed, so
        // both are inside the window between the absence question and the write. What
        // the run actually shows is that the loser does not reach the filter's verdict
        // at all: it is refused by Mongo with a write conflict (P2034) on the document,
        // recorded below as `refused:P2034`, and the boundary retries the completion.
        // A replica set does not produce the state this comment used to claim - a
        // snapshot that still sees the row absent while the counter exists, where the
        // filter alone decides and no conflict is raised. The timeout is only so a run
        // that never gets a second arrival fails on its assertions rather than hanging.
        await Promise.race([firstSettled, new Promise((resolve) => setTimeout(resolve, 3000))]);
      }
      try {
        const wrote = await realRepair(client, couponId);
        repairs.push(wrote ? "wrote" : "missed");
        return wrote;
      } catch (error) {
        // A write conflict on the document is the other way this write refuses to be
        // the second writer; the boundary retries the whole completion, and the retry
        // finds a counter and takes the compare-and-set path.
        repairs.push(`refused:${(error as any)?.code ?? (error as any)?.constructor?.name}`);
        throw error;
      }
    }) as unknown as (...args: unknown[]) => any);

  // What serializes them: takeFirstCouponUse's own filter, `usedCount: null`, on one
  // document - exactly one writer's `$set` matches - and, when the two transactions
  // do write it together, Mongo's write conflict, which the boundary in
  // completeOrders already retries. Nothing in this test is arranged to help.
  const firstRun = complete(orderFor(seeded, first, 0), seeded.userIds[0]).finally(() => releaseSecond());
  const secondRun = complete(orderFor(seeded, second, 1), seeded.userIds[1]);
  const results = await Promise.allSettled([firstRun, secondRun]);
  await new Promise((resolve) => setTimeout(resolve, 50));
  repairSpy.mockRestore();
  logs.restore();

  const fulfilled = results.filter((r) => r.status === "fulfilled").length;
  const rejections = results
    .filter((r): r is PromiseRejectedResult => r.status === "rejected")
    .map((r) => describeError(r.reason));
  const coupon = await couponRow(seeded.couponId);
  const rows = [...(await redemptions(first)), ...(await redemptions(second))];

  process.stdout.write(
    `MEASURED concurrent: fulfilled=${fulfilled} rejections=${JSON.stringify(rejections)} counter=${JSON.stringify(coupon?.usedCount)} redemptions=${rows.length} repairs=${JSON.stringify(repairs)}\n`,
  );

  // One use per order that completed, no more and no fewer: the counter and the
  // redemption rows have to agree with the number of buyers who were served.
  expect(rows).toHaveLength(fulfilled);
  expect(coupon?.usedCount).toBe(fulfilled);

  // The write evidence: exactly one of the two completions reports that it modified
  // the document. This assertion does not pin the filter, and it cannot: with the
  // filter loosened to `_id` alone this case passes byte-identically, because the
  // loser never reaches the filter (see the write conflict above). The filter is
  // pinned by tests/integration/coupon-first-use.transaction.spec.ts, where the same
  // loosening fails one of its five cases. Kept here because it still states the
  // outcome a buyer must see: one modification, one redemption, no cap refusal.
  expect(repairs.length).toBeGreaterThan(0);
  expect(repairs.filter((outcome) => outcome === "wrote")).toHaveLength(1);

  // The cap is 5, so a refusal here is not the cap. If this ever fails, the two
  // writers did not serialize and the loser was told a code was spent that is not.
  expect(rejections.filter((r) => r.includes("(cap)"))).toHaveLength(0);
});

it("leaves the counter untouched when the per-user refusal aborts the completion", async () => {
  // The per-user gate takes the use first and refuses after, and the product relies on
  // the enclosing $transaction rolling that increment back. A mock's $transaction cannot
  // show it: the fake row keeps the increment. So this reads the stored counter after the
  // refusal - the one assertion a mock can never make - and the refusal itself is asserted
  // first, so the case cannot pass by refusing earlier for a different reason.
  const seeded = await seed(1);
  const [orderId] = seeded.orderIds;

  // A counter that is present, so the missing-counter repair is not the path under test,
  // a per-user limit of one, and this buyer already holding that one use. The patch is
  // scoped to this case: beforeEach empties discount_codes and coupon_redemptions, so the
  // next case seeds its own row and cannot inherit this usedCount.
  await prisma.$runCommandRaw({
    update: "discount_codes",
    updates: [
      {
        q: { _id: { $oid: seeded.couponId } },
        u: { $set: { usedCount: 1, perUserLimit: 1 } },
      },
    ],
  });
  await prisma.$runCommandRaw({
    insert: "coupon_redemptions",
    documents: [
      {
        _id: { $oid: hexId() },
        couponId: { $oid: seeded.couponId },
        userId: { $oid: seeded.userIds[0] },
        orderId: { $oid: hexId() },
        dedupeKey: `earlier-${orderId}`,
      } as Prisma.InputJsonObject,
    ],
  });

  const logs = captureLogs();
  let rejection: string | null = null;
  try {
    await complete(orderFor(seeded, orderId, 0), seeded.userIds[0]);
  } catch (error) {
    rejection = describeError(error);
  }
  await new Promise((resolve) => setTimeout(resolve, 50));
  logs.restore();

  const order = await orderRow(orderId);
  const coupon = await couponRow(seeded.couponId);
  const rows = await redemptions(orderId);

  process.stdout.write(
    `MEASURED per-user: rejection=${JSON.stringify(rejection)} order=${JSON.stringify(order?.status)} counter=${JSON.stringify(coupon?.usedCount)} redemptions=${rows.length}\n`,
  );

  // (a) refused on the buyer's own limit, not the code's cap.
  expect(rejection).toContain("(per-user)");
  // (b) the assertion this case exists for: the increment the gate took is gone, because
  // the transaction rolled it back. Move the throw outside the transaction and this reds:
  // measured, counter=2, order="Paid", redemptions=1. Jest stops at the first failed
  // assertion, so (b) is the line it reports; (c) and (d) are false in that state too.
  // What this case reds on is a lost rollback, wherever that surfaces.
  expect(coupon?.usedCount).toBe(1);
  // (c) nothing was recorded for the refused order.
  expect(rows).toHaveLength(0);
  // (d) the order is where it started.
  expect(order?.status).toBe("pending_payment");
});
