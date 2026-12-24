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
//
// The last case here is the other direction: a provider read that fails. The stand-in cannot answer
// an outage - it answers the calls our code makes - so that case starts a provider of its own that
// fails exactly one route, the refund list, and answers the rest the way the stand-in does. What it
// holds is the consequence no case held before: when the list read threw, nothing was sent. Sending
// when the provider's state was never read is how a buyer is paid twice for one order.
import { spawn, type ChildProcess } from "child_process";
import http from "node:http";
import prisma from "@packages/libs/prisma";
import { STRIPE_MAX_RETRIES } from "@packages/libs/stripe/client";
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

// A provider that fails the one route the guard depends on.
//
// The refusal to send is only worth anything if the read that failed was a real attempt: a case
// where nothing was asked would also see no send. So this records every call with the status it
// answered, and the case reads both halves off that log - the read happened and failed, the send
// did not happen.
type ProviderCall = { method: string; path: string; query: Record<string, string>; status: number };

const startFailingReadStub = async () => {
  const seen: ProviderCall[] = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://stub");
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const reply = (status: number, body: unknown) => {
        seen.push({
          method: req.method ?? "",
          path: url.pathname,
          query: Object.fromEntries(url.searchParams),
          status,
        });
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(body));
      };
      // The outage. A 5xx from the provider, which the real client answers by throwing rather
      // than by returning an empty list - the distinction this whole guard exists for.
      if (req.method === "GET" && url.pathname === "/v1/refunds") {
        return reply(500, {
          error: { type: "api_error", message: "stub: the refund list could not be read" },
        });
      }
      // A send that does get made lands here and is counted, so the case can say it saw none
      // rather than that the request failed somewhere the run cannot see.
      if (req.method === "POST" && url.pathname === "/v1/refunds") {
        const params = new URLSearchParams(raw);
        return reply(200, {
          id: "re_stub_failing_read",
          object: "refund",
          status: "succeeded",
          amount: Number(params.get("amount") ?? 0),
          currency: "egp",
          payment_intent: params.get("payment_intent"),
        });
      }
      // The intent read the send builds its body from, so a code path that got past the guard
      // reaches the send instead of stopping on a missing route.
      const intentMatch = /^\/v1\/payment_intents\/([^/]+)$/.exec(url.pathname);
      if (req.method === "GET" && intentMatch) {
        return reply(200, {
          id: intentMatch[1],
          object: "payment_intent",
          status: "succeeded",
          transfer_data: null,
          application_fee_amount: null,
        });
      }
      return reply(404, {
        error: { type: "invalid_request_error", message: `stub: no route for ${req.method} ${url.pathname}` },
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return {
    port: (server.address() as { port: number }).port,
    seen,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
};

describe("a refund-list read that fails", () => {
  let provider: Awaited<ReturnType<typeof startFailingReadStub>>;
  let refundModule: any;

  beforeAll(async () => {
    provider = await startFailingReadStub();
    // processRefund builds its client on first use from the environment, and the module above is
    // already loaded against the stand-in, so this one is required fresh with the failing host set.
    // The suite requires a key to be set (jest.integration.config.js says so); this is the
    // fallback for a run that has none, and the stub ignores what it signs.
    process.env.STRIPE_SECRET_KEY ||= "sk_test_local_stub";
    process.env.STRIPE_API_HOST = "127.0.0.1";
    process.env.STRIPE_API_PORT = String(provider.port);
    process.env.STRIPE_API_PROTOCOL = "http";
    jest.resetModules();
    refundModule = require("../../apps/order-service/src/utils/processRefund");
  });

  afterAll(async () => {
    await provider.close();
    // Back to the stand-in the rest of the file drives, so a case added after this one is not
    // pointed at a provider that answers one route.
    process.env.STRIPE_API_PORT = String(PORT);
    jest.resetModules();
  });

  it("sends nothing when the provider's refund list cannot be read", async () => {
    const answer = await refundModule.processRefund({
      id: "order-stub-unreadable",
      paymentMethod: "Credit Card",
      paymentIntentId: "pi_stub_unreadable",
      total: 300,
    });

    const reads = provider.seen.filter((call) => call.method === "GET" && call.path === "/v1/refunds");
    const sends = provider.seen.filter((call) => call.method === "POST" && call.path === "/v1/refunds");

    // The read was attempted, for this order's payment, and the provider answered it with a
    // failure. Without this the "no send" below would pass on a run where nothing was asked:
    // one attempt plus the single retry the shared client options allow.
    expect(reads).toHaveLength(STRIPE_MAX_RETRIES + 1);
    expect(reads.map((call) => call.query.payment_intent)).toEqual([
      "pi_stub_unreadable",
      "pi_stub_unreadable",
    ]);
    expect(reads.map((call) => call.status)).toEqual([500, 500]);

    // The consequence, which is what the row is about: a provider whose state was never read is
    // not a provider that said no, and nothing may be sent on an answer nobody got.
    expect(sends).toHaveLength(0);
    expect(answer.refunded).toBe(false);
    expect(answer.pending).toBe(false);
    expect(answer.manual).toBe(true);
    expect(answer.manualReason).toBe("provider-unreadable");
  });
});
