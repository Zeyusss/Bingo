// What the settle asks the provider to send, measured at the provider's own call log.
//
// The unit case in tests/unit/reconcile-refunds.spec.ts pins the argument the sweep hands
// `processRefund`, and that is as far as a double can see. The figure that actually moves
// is built inside `processRefund` from that argument, and the only place both halves are
// visible at once is a real client against a provider that records what it was asked. So
// this spec starts the Stripe stand-in as its own process, points a real Stripe client at
// it, and drives the row the verifier drove on the live stack: a cancelled order whose
// recorded cap is 50.00 while its total is 300.00.
//
// What it does not prove: that Stripe would accept this request. The stand-in answers the
// calls our code makes and records them; it is the request we build that is under test.
import { spawn, type ChildProcess } from "child_process";
import prisma from "@packages/libs/prisma";
const { assertTestDatabase } = require("../support/test-database");

jest.setTimeout(120000);

const PORT = 12113;
const BASE = `http://127.0.0.1:${PORT}`;
const INTENT = "pi_stub_settle_cap";

const startStub = async (): Promise<ChildProcess> => {
  const child = spawn(process.execPath, ["tests/e2e/stripe-stub-serve.mjs"], {
    env: { ...process.env, STRIPE_STUB_PORT: String(PORT) },
    stdio: "ignore",
  });
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const response = await fetch(`${BASE}/__calls`);
      if (response.ok) return child;
    } catch {
      // not listening yet
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  child.kill();
  throw new Error("the stripe stand-in did not start");
};

type Call = { method: string; path: string; params?: Record<string, string> };
const calls = async (): Promise<Call[]> =>
  ((await (await fetch(`${BASE}/__calls`)).json()) as { calls: Call[] }).calls;

describe("the amount the settle asks the provider to send", () => {
  let stub: ChildProcess;
  let orderId = "";
  // Loaded after the stub is listening: processRefund builds its client at module load and
  // reads the provider's host from the environment then.
  let settlePendingRefund: any;
  let refundAlreadyIssued: any;
  let refundAtProvider: any;
  let processRefund: any;

  beforeAll(async () => {
    assertTestDatabase(
      process.env.MONGO_TEST_URL ?? process.env.DATABASE_URL,
      "tests/integration/settle-refund-amount-live.spec.ts",
    );
    stub = await startStub();
    process.env.STRIPE_API_HOST = "127.0.0.1";
    process.env.STRIPE_API_PORT = String(PORT);
    process.env.STRIPE_API_PROTOCOL = "http";
    const provider = require("../../apps/order-service/src/utils/processRefund");
    refundAlreadyIssued = provider.refundAlreadyIssued;
    refundAtProvider = provider.refundAtProvider;
    processRefund = provider.processRefund;
    settlePendingRefund = require("../../apps/order-service/src/utils/settle-pending-refund").settlePendingRefund;

    const order = await (prisma as any).orders.create({
      data: {
        stateVersion: 0,
        shopId: "6b1afe1dae55aa51c5f74c63",
        userId: "6b1afe1dae55aa51c5f74c64",
        products: [],
        total: 300,
        status: "Cancelled",
        refundStatus: "pending",
        isDeleted: false,
        paymentMethod: "Credit Card",
        paymentIntentId: INTENT,
        sessionId: "cs_stub_settle_cap",
        platformFeeMinor: 0,
        notifyAttempts: 0,
        paymentFailureCount: 0,
        // The cancel path's own reservation, and the cap a person still has to send: fifty
        // pounds on a three-hundred pound order, with nothing settled and no base to measure
        // the marker from.
        refundedMinor: 0,
        refundOwedMinor: 5000,
        refundSettledMinor: 0,
        refundSettledBaseMinor: 0,
      },
    });
    orderId = order.id;
  });

  afterAll(async () => {
    if (orderId) await (prisma as any).orders.deleteMany({ where: { id: orderId } });
    stub?.kill();
    // Same reason as the sweep's provider stub: this file built a client of its own and the pool
    // must not outlive it. See dispute-stamp-sweep-provider.spec.ts.
    await prisma.$disconnect();
  });

  it("records the money it moved on a row whose commitment never settled", async () => {
    // An ordinary cancel of an order carrying a committed refund that has not settled: the cancel
    // writes the cap as the total less `refundedMinor` and the base as the marker, so this row owes
    // 50.00 while the marker stands at 0. Priced from the order's remainder the pass would record
    // 300.00 as moved - money nobody was asked for - and the order would read as fully refunded.
    const order = await (prisma as any).orders.create({
      data: {
        stateVersion: 0,
        shopId: "6b1afe1dae55aa51c5f74c63",
        userId: "6b1afe1dae55aa51c5f74c64",
        products: [],
        total: 300,
        status: "Cancelled",
        refundStatus: "pending",
        isDeleted: false,
        paymentMethod: "Credit Card",
        paymentIntentId: "pi_stub_settle_unsettled",
        sessionId: "cs_stub_settle_unsettled",
        platformFeeMinor: 0,
        notifyAttempts: 0,
        paymentFailureCount: 0,
        refundedMinor: 25000,
        refundOwedMinor: 5000,
        refundSettledMinor: 0,
        refundSettledBaseMinor: 0,
      },
    });
    const logger = { info: () => {}, warning: () => {}, error: () => {} };
    const before = (await calls()).length;

    await settlePendingRefund(
      await (prisma as any).orders.findUnique({ where: { id: order.id } }),
      { prisma, refundAlreadyIssued, refundStateAtProvider: refundAtProvider, processRefund, logger },
    );

    const made = (await calls()).slice(before);
    const sends = made.filter((call) => call.method === "POST" && call.path === "/v1/refunds");
    expect(made.filter((call) => call.method === "GET" && call.path === "/v1/refunds")).toHaveLength(1);
    expect(sends).toHaveLength(1);
    expect(sends[0].params?.amount).toBe("5000");

    const after = await (prisma as any).orders.findUnique({ where: { id: order.id } });
    // The marker counts the money that moved, so it lands on the 50.00 this pass sent.
    expect(after.refundSettledMinor).toBe(5000);
    const events = await (prisma as any).order_events.findMany({
      where: { orderId: order.id, kind: "refund_settled" },
    });
    expect(events).toHaveLength(1);
    expect(events[0].data.amountMinor).toBe(5000);
    // Fifty of three hundred went back, so the log says the order was not fully refunded. The
    // column's "refunded" is the overstatement, and reconciling that is not this cut's job.
    expect(events[0].data.full).toBe(false);
    await (prisma as any).orders.deleteMany({ where: { id: order.id } });
    await (prisma as any).order_events.deleteMany({ where: { orderId: order.id } });
  });

  it("settles the row a plain cancel produces, with the log and the columns agreeing", async () => {
    // The row shape order-cancel.ts writes when part of the money has already gone back: the cap is
    // the total less what was refunded, and the base is the marker as it stood. Here 250.00 of 300.00
    // is already settled, so the row owes 50.00 - and the figure that moves is the same 50.00 the
    // order's own log will state.
    const order = await (prisma as any).orders.create({
      data: {
        stateVersion: 0,
        shopId: "6b1afe1dae55aa51c5f74c63",
        userId: "6b1afe1dae55aa51c5f74c64",
        products: [],
        total: 300,
        status: "Cancelled",
        refundStatus: "pending",
        isDeleted: false,
        paymentMethod: "Credit Card",
        paymentIntentId: "pi_stub_settle_partial",
        sessionId: "cs_stub_settle_partial",
        platformFeeMinor: 0,
        notifyAttempts: 0,
        paymentFailureCount: 0,
        refundedMinor: 25000,
        refundOwedMinor: 5000,
        refundSettledMinor: 25000,
        refundSettledBaseMinor: 25000,
      },
    });
    const logger = { info: () => {}, warning: () => {}, error: () => {} };
    const before = (await calls()).length;

    await settlePendingRefund(
      await (prisma as any).orders.findUnique({ where: { id: order.id } }),
      { prisma, refundAlreadyIssued, refundStateAtProvider: refundAtProvider, processRefund, logger },
    );

    const made = (await calls()).slice(before);
    const sends = made.filter((call) => call.method === "POST" && call.path === "/v1/refunds");
    expect(sends).toHaveLength(1);
    expect(sends[0].params?.amount).toBe("5000");
    expect(made.filter((call) => call.method === "GET" && call.path === "/v1/refunds")).toHaveLength(1);

    // The order's own record of what moved, which is what an auditor reads.
    const after = await (prisma as any).orders.findUnique({ where: { id: order.id } });
    expect(after.refundStatus).toBe("refunded");
    expect(after.refundSettledMinor).toBe(30000);
    expect(after.refundedMinor).toBe(30000);
    const events = await (prisma as any).order_events.findMany({
      where: { orderId: order.id, kind: "refund_settled" },
    });
    expect(events).toHaveLength(1);
    // The log states the money that moved, not the order's total and not the marker's total.
    expect(events[0].data.amountMinor).toBe(5000);
    expect(events[0].data.full).toBe(true);
    await (prisma as any).orders.deleteMany({ where: { id: order.id } });
    await (prisma as any).order_events.deleteMany({ where: { orderId: order.id } });
  });

  it("sends the cap, not the order's total", async () => {
    const logger = { info: () => {}, warning: () => {}, error: () => {} };
    const before = (await calls()).length;

    await settlePendingRefund(
      await (prisma as any).orders.findUnique({ where: { id: orderId } }),
      { prisma, refundAlreadyIssued, refundStateAtProvider: refundAtProvider, processRefund, logger },
    );

    const made = (await calls()).slice(before);
    const sends = made.filter((call) => call.method === "POST" && call.path === "/v1/refunds");
    expect(sends).toHaveLength(1);
    // The provider was asked for the fifty pounds the row owes, not the three hundred it cost.
    expect(sends[0].params?.amount).toBe("5000");
    expect(sends[0].params?.payment_intent).toBe(INTENT);
    // And the send did not list the intent a second time: this sweep asks that question
    // itself and passes `providerChecked` to say so, which only works when the flag reaches
    // the send's options rather than riding on the order.
    expect(made.filter((call) => call.method === "GET" && call.path === "/v1/refunds")).toHaveLength(1);
  });
});
