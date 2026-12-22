// A line whose `orderId` is a plain string, read the way the case decision reads lines.
//
// `order_items.orderId` is declared `@db.ObjectId`, so Prisma casts a filter value to an
// ObjectId and a row a script wrote with a plain string can never match it. The decision prices
// a refund from these lines (`case-decision.ts`, the line read before `allocateDecisionLines`),
// so a miss does not make a guard stricter: it caps the allocation at zero and refuses a full
// refund on an order that has lines, with "nothing left to refund".
//
// This case drives the read the decision now takes, against a real row of each type, and states
// what the typed read answers on the same data - which is the defect, measured rather than
// described.
import { randomBytes } from "node:crypto";
import prisma from "@packages/libs/prisma";
const { assertTestDatabase } = require("../support/test-database");

jest.setTimeout(120000);

const id = () => randomBytes(12).toString("hex");

describe("the lines the case decision prices a refund from", () => {
  let readOrderItemsEitherType: any;
  const orderId = id();
  const typedItemId = id();
  const stringItemId = id();
  const productId = id();

  beforeAll(async () => {
    assertTestDatabase(
      process.env.MONGO_TEST_URL ?? process.env.DATABASE_URL,
      "tests/integration/order-items-both-id-types-live.spec.ts",
    );
    readOrderItemsEitherType = require("@packages/utils/order-case-rows").readOrderItemsEitherType;

    await (prisma as any).orders.create({
      data: {
        id: orderId,
        stateVersion: 0,
        shopId: id(),
        userId: id(),
        products: [],
        total: 300,
        status: "Delivered",
        isDeleted: false,
        paymentMethod: "Credit Card",
        paymentIntentId: `pi_stub_items_${orderId}`,
        sessionId: `cs_stub_items_${orderId}`,
        platformFeeMinor: 0,
        notifyAttempts: 0,
        paymentFailureCount: 0,
        refundedMinor: 0,
      },
    });

    // The row the app writes: `orderId` is an ObjectId.
    await (prisma as any).order_items.create({
      data: { id: typedItemId, orderId, productId, quantity: 1, price: 100 },
    });

    // The row a script wrote: the same order id, as a plain string. Written through the raw
    // command because the typed client casts every `orderId` it is given.
    await (prisma as any).$runCommandRaw({
      insert: "order_items",
      documents: [
        {
          _id: { $oid: stringItemId },
          orderId,
          productId: { $oid: productId },
          quantity: 2,
          price: 100,
          createdAt: { $date: new Date("2026-12-01T00:00:00.000Z").toISOString() },
        },
      ],
    });
  });

  afterAll(async () => {
    await (prisma as any).$runCommandRaw({
      delete: "order_items",
      deletes: [{ q: { _id: { $in: [{ $oid: typedItemId }, { $oid: stringItemId }] } }, limit: 0 }],
    });
    await (prisma as any).orders.deleteMany({ where: { id: orderId } });
    await prisma.$disconnect();
  });

  it("answers the string-keyed line the typed read cannot see", async () => {
    // What the read this replaced answered on this data: the typed row, and nothing for the
    // string one. That silence is the refusal, so it is asserted rather than assumed.
    const typed = await (prisma as any).order_items.findMany({ where: { orderId } });
    expect(typed.map((row: any) => String(row.id))).toEqual([typedItemId]);

    const lines = await readOrderItemsEitherType(prisma, orderId);
    expect(lines.map((line: any) => line.id).sort()).toEqual([stringItemId, typedItemId].sort());
    // The four figures the decision prices from, decoded from the raw reply rather than left as
    // BSON wrappers: a `$numberInt` added to a total answers NaN, and a string id that stays a
    // wrapper names a line nobody can allocate.
    const stringLine = lines.find((line: any) => line.id === stringItemId);
    expect(stringLine).toEqual({ id: stringItemId, productId, quantity: 2, price: 100 });
  });
});
