// The claim release, driven through the route rather than through a call to the
// handler.
//
// createOrder claims the Stripe event with SET NX before it does any work, and
// hands that claim back when it answers 500 so the retry Stripe sends in seconds
// is handled instead of being read as a duplicate. tests/unit/stripe-webhook-claim.spec.ts
// proves the branch runs when createOrder is called with a hand-built request.
// That leaves the delivery path unproven: the route reads the signature off the
// header, parses the body as raw bytes and only then reaches the handler, and a
// release that depends on anything the direct call supplies (a rawBody set by
// the caller, a request object shaped by the test) would pass there and fail on
// a real delivery.
//
// So this mounts the same registration main.ts uses - the raw parser, the
// rawBody handoff, the handler - on a real server on an ephemeral port, posts a
// real HTTP request through it, and reads the claim back out of the store.
//
// The Redis fake is a Map, and the assertions are written so that a fake which
// answered for any key could not satisfy them: the key asserted is the one the
// handler asked the store to delete, compared against the key the handler asked
// the store to set, and both are checked to carry the event id this request
// posted. The claim-key assertion therefore reports what the handler did, not
// what the fake was told to do.
const constructEvent = jest.fn();

jest.mock("stripe", () => {
  return class StripeMock {
    webhooks = { constructEvent };
  };
}, { virtual: true });

type RedisCall = { op: string; key: string; args: unknown[] };
const redisCalls: RedisCall[] = [];
const store = new Map<string, string>();

const redisMock = {
  set: jest.fn(async (key: string, value: string, ...args: unknown[]) => {
    redisCalls.push({ op: "set", key, args: [value, ...args] });
    const nx = args.some((arg) => arg === "NX");
    if (nx && store.has(key)) return null;
    store.set(key, value);
    return "OK";
  }),
  get: jest.fn(async (key: string) => store.get(key) ?? null),
  ttl: jest.fn(async (key: string) => (store.has(key) ? 60 : -2)),
  del: jest.fn(async (key: string) => {
    redisCalls.push({ op: "del", key, args: [] });
    return store.delete(key) ? 1 : 0;
  }),
};
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: redisMock }));

// A paid session with no orders is the state the release exists for, and the row
// store is the shared double seeded with nothing: findMany answers an empty list and
// findFirst answers null because there are no rows, not because a Proxy said so. A
// model call this test does not intend to reach now throws with the field or the model
// named, which is what the comment here used to claim while a Proxy answered every
// call with null.
jest.mock("@packages/libs/prisma", () => {
  const client: any = {};
  return { __esModule: true, default: client, prisma: client };
});

jest.mock("../../apps/order-service/src/utils/processRefund", () => ({
  processRefund: jest.fn(),
  refundAlreadyIssued: jest.fn(),
}));
jest.mock("../../apps/order-service/src/utils/stock-reservation", () => ({
  releaseReservation: jest.fn(),
}));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({
    info: jest.fn(),
    warning: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  }),
}));

import http from "node:http";
import express from "express";
import bodyParser from "body-parser";
import prismaMock from "@packages/libs/prisma";
import { createOrder } from "../../apps/order-service/src/controllers/order";
import { prismaDouble } from "../helpers/prisma-double";

const SCHEMA = {
  orders: [
    "id", "stateVersion", "lastEventAt", "shopId", "userId", "user", "products", "total", "status",
    "sessionId", "paymentIntentId", "deliveryStatus", "address", "paymentMethod", "couponCode",
    "discount", "shippingFee", "notes", "shippingAddressId", "shippingAddressSnapshot",
    "discountAmount", "createdAt", "updatedAt", "recoveryEmailSentAt", "recoveryEmailAttempts",
    "recoveryEmailLastAttemptAt", "checkoutExpiresAt", "deliveredAt", "deliveryConfirmedAt",
    "deliveryConfirmReminderSentAt", "deliveryDisputedAt", "deliveryDisputeNote", "items", "shop",
    "isDeleted", "deletedAt", "refundStatus", "refundUnattributedAt", "refundedMinor",
    "refundSettledMinor", "refundSettledAt", "refundSettledBaseMinor", "platformFeeMinor",
    "fundsHeldBy", "cashRemittedAt", "cashRemittedBy", "platformFeeRecordedAt",
    "needsReconciliationAt", "reconciliationReason", "reconciliationKind",
    "reconciliationClearedAt", "reconciliationClearedBy", "reconciliationClearedReason",
    "chargebackLostMinor", "chargebackLostAt", "chargebackDisputeId", "refundAttempts",
    "refundLastAttemptAt", "refundNotifiedAt", "refundNote", "refundOwedMinor", "sweepAttemptedAt",
    "paidIntentSeenAt", "notifyPendingAt", "notifiedAt", "notifyAttempts", "lastNotifyError",
    "notifyLeaseUntil", "notifyAbandonedAt", "lastPaymentError", "paymentFailureCount",
    "estimatedDeliveryAt", "estimatedDeliverySource", "fundsFrozenAt", "openCaseId",
    "releasedMinor", "releaseNumber", "releaseRefusedAt", "releaseRefusedReason",
    "releaseRefusedCaseId",
  ],
  users: ["id", "tokenVersion", "name", "email", "phone", "role", "isDeleted", "deletedAt"],
  shops: ["id", "name", "slug", "isDeleted", "deletedAt"],
  order_items: ["id", "orderId", "productId", "quantity", "price", "shopId"],
  products: ["id", "name", "stock", "sale_price", "regular_price", "shopId"],
  notifications: ["id", "receiverId", "title", "message", "createdAt", "read"],
  coupon_redemptions: ["id", "code", "userId", "orderId"],
  discount_codes: ["id", "code", "value", "type", "isActive"],
};

let double: ReturnType<typeof prismaDouble>;

const EVENT_ID = "evt_http_release_1";
const SESSION_ID = "cs_http_release_1";

const event = {
  id: EVENT_ID,
  type: "payment_intent.succeeded",
  data: {
    object: {
      id: "pi_http_release_1",
      amount_received: 25000,
      metadata: { sessionId: SESSION_ID, userId: "buyer-http-1" },
    },
  },
};

let server: http.Server;
let port = 0;

beforeAll(async () => {
  const app = express();
  // The registration from apps/order-service/src/main.ts, without the rate
  // limiter: the limiter counts the unsigned path and is covered by
  // tests/unit/create-order-limiter.spec.ts.
  app.post(
    "/api/create-order",
    bodyParser.raw({ type: "application/json" }),
    (req, _res, next) => {
      (req as any).rawBody = req.body;
      next();
    },
    createOrder,
  );
  server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  port = (server.address() as any).port;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  redisCalls.length = 0;
  store.clear();
  double = prismaDouble(SCHEMA, { orders: [], users: [], shops: [], order_items: [], products: [] });
  for (const key of Object.keys(prismaMock as any)) delete (prismaMock as any)[key];
  Object.assign(prismaMock as any, double.client);
  jest.clearAllMocks();
  jest.spyOn(console, "error").mockImplementation(() => undefined);
  constructEvent.mockReturnValue(event);
});

describe("the paid-event claim, over a real delivery", () => {
  it("hands the claim back when the delivery answers 500, so the retry is not read as a duplicate", async () => {
    const body = JSON.stringify(event);

    const response = await fetch(`http://127.0.0.1:${port}/api/create-order`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "stripe-signature": "t=1700000000,v1=deadbeefdeadbeef",
      },
      body,
    });

    // The signature was read off the header and verified over the raw bytes this
    // request carried: the route's parser is what the handler consumed.
    expect(response.status).toBe(500);
    expect(constructEvent).toHaveBeenCalledTimes(1);
    const rawBody = constructEvent.mock.calls[0][0];
    expect(Buffer.isBuffer(rawBody)).toBe(true);
    expect(JSON.parse(String(rawBody))).toEqual(event);
    expect(constructEvent.mock.calls[0][1]).toBe("t=1700000000,v1=deadbeefdeadbeef");

    // The handler claimed this event before doing the work ...
    const claimed = redisCalls.filter((call) => call.op === "set" && call.key === `stripe-event:${EVENT_ID}`);
    expect(claimed).toHaveLength(1);
    expect(claimed[0].args).toContain("NX");
    expect(claimed[0].args).toContain(60);

    // ... and released exactly that claim when it answered 500. The key is the
    // one the handler set, not a key the fake invented, and it carries the event
    // id this request posted.
    const released = redisCalls.filter((call) => call.op === "del");
    expect(released).toHaveLength(1);
    expect(released[0].key).toBe(claimed[0].key);
    expect(released[0].key).toContain(EVENT_ID);

    // The store agrees: the claim is gone, which is what lets the retry in.
    expect(store.has(`stripe-event:${EVENT_ID}`)).toBe(false);
  });
});
