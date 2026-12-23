// The census write pins the settled marker to the read its own transaction takes.
//
// `recordRefundedMinor` prices the marker from the row it reads inside the caller's transaction,
// and on a row that carries no marker the answer is an absolute SET. Without a pin in the where,
// a marker that rose between that read and this write is replaced by a figure computed against
// the value it has already left: money un-counted on the column every hand payout is priced from,
// and nothing throws. The window is driven by construction here - the proxy hands the function the
// row it asked for and then settles 200.00 before the write runs - so no timing is involved.
import { randomBytes } from "node:crypto";
import prisma from "@packages/libs/prisma";
const { assertTestDatabase } = require("../support/test-database");

jest.setTimeout(120000);

const id = () => randomBytes(12).toString("hex");

describe("the census write and a marker that moves in its window", () => {
  let recordRefundedMinor: any;

  beforeAll(() => {
    assertTestDatabase(
      process.env.MONGO_TEST_URL ?? process.env.DATABASE_URL,
      "tests/integration/refund-minor-marker-pin-live.spec.ts",
    );
    recordRefundedMinor = require("../../apps/order-service/src/utils/order-refund-record").recordRefundedMinor;
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it("refuses the write rather than setting a stale figure over the one that landed", async () => {
    const orderId = id();
    await (prisma as any).orders.create({
      data: {
        id: orderId,
        stateVersion: 0,
        shopId: id(),
        userId: id(),
        products: [],
        total: 300,
        status: "Cancelled",
        refundStatus: "pending",
        isDeleted: false,
        paymentMethod: "Credit Card",
        paymentIntentId: `pi_stub_census_${orderId}`,
        sessionId: `cs_stub_census_${orderId}`,
        platformFeeMinor: 0,
        notifyAttempts: 0,
        paymentFailureCount: 0,
        // Nothing settled when this write reads the row: no marker at all.
        refundedMinor: 0,
      },
    });

    // The transaction handle the function is handed. Its read answers the row and then the second
    // writer settles 200.00, which is the window between the read and the write.
    let raised = false;
    const tx = {
      orders: {
        findUnique: async (args: any) => {
          const row = await (prisma as any).orders.findUnique(args);
          if (!raised) {
            raised = true;
            await (prisma as any).orders.updateMany({
              where: { id: orderId },
              data: { refundSettledMinor: 20000 },
            });
          }
          return row;
        },
        updateMany: async (args: any) => (prisma as any).orders.updateMany(args),
      },
    };

    const result = await recordRefundedMinor({
      tx,
      orderId,
      amountMinor: 5000,
      orderTotalMinor: 30000,
      moneyMoved: true,
      moneySettled: true,
      refundId: "re_census_pin",
    });

    const after = await (prisma as any).orders.findUnique({ where: { id: orderId } });
    // The marker the row held when the write ran is still there. The write missed on the pin
    // rather than setting 50.00 over 200.00, and it wrote nothing else either.
    expect(after.refundSettledMinor).toBe(20000);
    expect(after.refundedMinor).toBe(0);
    expect(result).toMatchObject({ ok: false, reason: "conflict" });

    await (prisma as any).orders.deleteMany({ where: { id: orderId } });
  });

  // The shape a pending decision takes: `moneyMoved: true, moneySettled: false`
  // (`case-decision.ts` passes `refundCommittedByStatus` and `moneySettledByStatus`, and the
  // second excludes `pending`). This write carries no marker, and it still prices its committed
  // figure from the marker it read - through `committedRefundDelta`'s `settledBeforeMinor` - so a
  // marker that moves in the window makes that figure stale whether or not the marker is written.
  it("refuses a commit whose marker moved even though this pass writes no marker", async () => {
    const orderId = id();
    await (prisma as any).orders.create({
      data: {
        id: orderId,
        stateVersion: 0,
        shopId: id(),
        userId: id(),
        products: [],
        total: 300,
        status: "Cancelled",
        refundStatus: "pending",
        isDeleted: false,
        paymentMethod: "Credit Card",
        paymentIntentId: `pi_stub_census_commit_${orderId}`,
        sessionId: `cs_stub_census_commit_${orderId}`,
        platformFeeMinor: 0,
        notifyAttempts: 0,
        paymentFailureCount: 0,
        refundedMinor: 0,
        refundOwedMinor: 20000,
      },
    });

    let raised = false;
    const tx = {
      orders: {
        findUnique: async (args: any) => {
          const row = await (prisma as any).orders.findUnique(args);
          if (!raised) {
            raised = true;
            await (prisma as any).orders.updateMany({
              where: { id: orderId },
              data: { refundSettledMinor: 20000 },
            });
          }
          return row;
        },
        updateMany: async (args: any) => (prisma as any).orders.updateMany(args),
      },
    };

    const result = await recordRefundedMinor({
      tx,
      orderId,
      amountMinor: 5000,
      orderTotalMinor: 30000,
      moneyMoved: true,
      moneySettled: false,
      refundId: "re_census_commit",
    });

    const after = await (prisma as any).orders.findUnique({ where: { id: orderId } });
    expect(after.refundedMinor).toBe(0);
    expect(after.refundSettledMinor).toBe(20000);
    expect(result).toMatchObject({ ok: false, reason: "conflict" });

    await (prisma as any).orders.deleteMany({ where: { id: orderId } });
  });

  // The pin is a top-level `AND` beside the committed-figure `OR`, and that composition is what
  // keeps both arms alive: flattened into a second top-level `OR`, Prisma keeps one of them, and
  // the arm that is dropped is the committed figure - on exactly the rows whose marker is null.
  // This case moves the committed figure and leaves the marker alone, so only the surviving
  // committed-figure arm can refuse it.
  it("does not overwrite a committed figure that moved in the window", async () => {
    const orderId = id();
    await (prisma as any).orders.create({
      data: {
        id: orderId,
        stateVersion: 0,
        shopId: id(),
        userId: id(),
        products: [],
        total: 300,
        status: "Cancelled",
        refundStatus: "pending",
        isDeleted: false,
        paymentMethod: "Credit Card",
        paymentIntentId: `pi_stub_census_arm_${orderId}`,
        sessionId: `cs_stub_census_arm_${orderId}`,
        platformFeeMinor: 0,
        notifyAttempts: 0,
        paymentFailureCount: 0,
        // No committed figure and no marker: the `unset` arm, which is the one a second top-level
        // OR would displace.
      },
    });

    let raised = false;
    const tx = {
      orders: {
        findUnique: async (args: any) => {
          const row = await (prisma as any).orders.findUnique(args);
          if (!raised) {
            raised = true;
            await (prisma as any).orders.updateMany({
              where: { id: orderId },
              data: { refundedMinor: 7000 },
            });
          }
          return row;
        },
        updateMany: async (args: any) => (prisma as any).orders.updateMany(args),
      },
    };

    const result = await recordRefundedMinor({
      tx,
      orderId,
      amountMinor: 5000,
      orderTotalMinor: 30000,
      moneyMoved: true,
      moneySettled: true,
      refundId: "re_census_arm",
    });

    const after = await (prisma as any).orders.findUnique({ where: { id: orderId } });
    // The row's committed figure moved, so the write that was priced from nothing must miss. The
    // marker stands still and stays absent: only the committed-figure arm can refuse this, which
    // is what makes the case fail if that arm is displaced by the pin's own OR.
    expect(after.refundedMinor).toBe(7000);
    expect(after.refundSettledMinor ?? null).toBeNull();
    expect(result).toMatchObject({ ok: false, reason: "conflict" });

    await (prisma as any).orders.deleteMany({ where: { id: orderId } });
  });
});
