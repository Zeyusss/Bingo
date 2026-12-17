// The recovery check against the real Stripe client, with only the network
// replaced.
//
// The rest of the suite mocks `stripe` with a jest.fn(), which resolves whatever
// a test hands it. That is fine for the arithmetic, and it is exactly how a
// defect hid here: a mock can answer `{ data: [] }` for a request the real client
// throws on, so "the provider could not be read" and "the provider has no refund"
// both looked like answers. This file starts the SDK's own client against a local
// socket, so the request, the retry and the error are the real ones - the
// question "could the real client have thrown where the mock returned?" is
// answered by the client itself rather than by a reading of its source.
//
// The client is built by processRefund.ts from STRIPE_API_HOST/PORT/PROTOCOL,
// the same override the end-to-end run uses, so the module under test is the one
// that talks to the socket.
import http from "node:http";
import { setNodeEnv } from "../helpers/env";

const KEY = "sk_test_local_stub";

type Reply = { status: number; body?: unknown } | "reset";

const startStub = async (reply: Reply) => {
  const seen: string[] = [];
  const server = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    if (reply === "reset") {
      // A provider that accepts the connection and drops it: what a network
      // failure looks like to the client, as opposed to an HTTP error.
      req.socket.destroy();
      return;
    }
    res.writeHead(reply.status, { "content-type": "application/json" });
    res.end(JSON.stringify(reply.body ?? {}));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as any).port as number;
  return {
    port,
    seen,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
};

// The module reads the host override and builds its client when it loads, so it
// is required fresh for each stub.
const loadRefundModule = (port: number) => {
  setNodeEnv("test");
  process.env.STRIPE_SECRET_KEY = KEY;
  process.env.STRIPE_API_HOST = "127.0.0.1";
  process.env.STRIPE_API_PORT = String(port);
  process.env.STRIPE_API_PROTOCOL = "http";
  jest.resetModules();
  return require("../../apps/order-service/src/utils/processRefund") as typeof import("../../apps/order-service/src/utils/processRefund");
};

const order = {
  id: "order-9",
  paymentMethod: "Credit Card",
  paymentIntentId: "pi_9",
  total: 10,
};

const realClient = (port: number) => {
  const Stripe = require("stripe");
  return new Stripe(KEY, {
    host: "127.0.0.1",
    port,
    protocol: "http",
    timeout: 4_000,
    // No retries here: this is the question "does the real client throw at all",
    // not how long it takes to give up.
    maxNetworkRetries: 0,
  });
};

afterAll(() => {
  delete process.env.STRIPE_API_HOST;
  delete process.env.STRIPE_API_PORT;
  delete process.env.STRIPE_API_PROTOCOL;
});

it("answers provider-unreadable when Stripe answers 500, and the real client throws there", async () => {
  const stub = await startStub({ status: 500, body: { error: { message: "upstream boom" } } });
  try {
    // The client itself, on the same socket: a 500 is an exception, not an empty
    // list. A mock that resolved { data: [] } here was more permissive than the
    // object it stood in for, and that is the gap this file closes.
    await expect(realClient(stub.port).refunds.list({ payment_intent: "pi_9" })).rejects.toThrow();

    const { refundAlreadyIssued } = loadRefundModule(stub.port);
    await expect(refundAlreadyIssued(order)).resolves.toBe("provider-unreadable");
    expect(stub.seen.length).toBeGreaterThan(0);
  } finally {
    await stub.close();
  }
}, 20_000);

it("answers provider-unreadable when the connection drops mid-request", async () => {
  const stub = await startStub("reset");
  try {
    await expect(realClient(stub.port).refunds.list({ payment_intent: "pi_9" })).rejects.toThrow();
    const { refundAlreadyIssued } = loadRefundModule(stub.port);
    await expect(refundAlreadyIssued(order)).resolves.toBe("provider-unreadable");
  } finally {
    await stub.close();
  }
}, 20_000);

it("answers not-issued when the real client reads an empty list", async () => {
  const stub = await startStub({
    status: 200,
    body: { object: "list", url: "/v1/refunds", has_more: false, data: [] },
  });
  try {
    const { refundAlreadyIssued } = loadRefundModule(stub.port);
    await expect(refundAlreadyIssued(order)).resolves.toBe("not-issued");
  } finally {
    await stub.close();
  }
}, 20_000);

it("answers unattributable when the real client reads a live refund it cannot tie to the order", async () => {
  const stub = await startStub({
    status: 200,
    body: {
      object: "list",
      url: "/v1/refunds",
      has_more: false,
      data: [{ id: "re_hand", object: "refund", status: "succeeded", amount: 5000 }],
    },
  });
  try {
    const { refundAlreadyIssued } = loadRefundModule(stub.port);
    await expect(refundAlreadyIssued({ ...order, total: 100 })).resolves.toBe("unattributable");
  } finally {
    await stub.close();
  }
}, 20_000);

it("answers issued when the real client reads this order's own settled refund", async () => {
  const stub = await startStub({
    status: 200,
    body: {
      object: "list",
      url: "/v1/refunds",
      has_more: false,
      data: [
        {
          id: "re_1",
          object: "refund",
          status: "succeeded",
          amount: 1000,
          metadata: { orderId: "order-9" },
        },
      ],
    },
  });
  try {
    const { refundAlreadyIssued } = loadRefundModule(stub.port);
    await expect(refundAlreadyIssued(order)).resolves.toBe("issued");
  } finally {
    await stub.close();
  }
}, 20_000);
