// The claim a Stripe delivery takes on an event, and what a second delivery of
// the same event answers.
//
// The claim exists so two deliveries of one event do not both run the handler.
// It also has to give the event back: an attempt that dies mid-way leaves the
// claim behind for the rest of its minute, and if the next delivery answers 200
// because the claim is there, Stripe stops retrying and the paid event is
// dropped without a trace. These specs pin the difference between a delivery
// racing a live attempt (200, the first one is working) and a delivery finding a
// claim that has outlived the handler bound (500, so a retry comes).
const constructEvent = jest.fn();

jest.mock("stripe", () => {
  return class StripeMock {
    webhooks = { constructEvent };
  };
}, { virtual: true });

jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), del: jest.fn(), eval: jest.fn(), set: jest.fn(), ttl: jest.fn() },
}));

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    orders: { findMany: jest.fn(), findFirst: jest.fn(), updateMany: jest.fn() },
    users: { findUnique: jest.fn(), findFirst: jest.fn() },
    notifications: { create: jest.fn() },
  },
}));

jest.mock("../../apps/order-service/src/utils/processRefund", () => ({
  processRefund: jest.fn(),
  refundAlreadyIssued: jest.fn(),
}));

jest.mock("@packages/mail", () => ({
  sendEmail: jest.fn().mockResolvedValue(undefined),
}));

jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({
    info: jest.fn(),
    warning: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  }),
}));

import redis from "@packages/libs/redis";
import prisma from "@packages/libs/prisma";
import { createOrder } from "../../apps/order-service/src/controllers/order";
import { claimStartedAt } from "../../apps/order-service/src/controllers/order/orders";

const cache = redis as any;
const db = prisma as any;

const NOW = 1_800_000_000_000;
const EVENT_KEY = "stripe-event:evt_1";

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.send = jest.fn().mockReturnValue(res);
  return res;
};

const deliver = async () => {
  const res = makeRes();
  const next = jest.fn();
  await createOrder(
    { headers: { "stripe-signature": "sig" }, rawBody: "{}" } as any,
    res,
    next,
  );
  return { res, next };
};

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(Date, "now").mockReturnValue(NOW);
  constructEvent.mockReturnValue({
    id: "evt_1",
    type: "payment_intent.succeeded",
    data: { object: { id: "pi_1", metadata: { sessionId: "session-1", userId: "user-1" } } },
  });
  cache.del.mockReset().mockResolvedValue(1);
  cache.eval.mockReset().mockResolvedValue(1);
  cache.ttl.mockResolvedValue(58);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe("a delivery that finds the event already claimed", () => {
  it("answers 500 when the claim has outlived the handler bound", async () => {
    cache.set.mockResolvedValue(null);
    cache.get.mockResolvedValue(JSON.stringify({ at: NOW - 50_000 }));
    cache.ttl.mockResolvedValue(10);

    const { res, next } = await deliver();

    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({ received: false });
    // Nothing ran: this delivery only reports that the event still needs doing.
    expect(db.orders.findMany).not.toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
  });

  it("answers 200 to a delivery racing an attempt that started seconds ago", async () => {
    cache.set.mockResolvedValue(null);
    cache.get.mockResolvedValue(JSON.stringify({ at: NOW - 2_000 }));
    cache.ttl.mockResolvedValue(58);

    const { res } = await deliver();

    expect(res.status).toHaveBeenCalledWith(200);
    expect(db.orders.findMany).not.toHaveBeenCalled();
  });

  it("ages a claim written before the value carried its start time, by its TTL", async () => {
    cache.set.mockResolvedValue(null);
    cache.get.mockResolvedValue("processing");
    // Five seconds of the minute left: taken 55s ago, past the bound.
    cache.ttl.mockResolvedValue(5);

    const { res } = await deliver();

    expect(res.status).toHaveBeenCalledWith(500);
  });

  it("treats an old-style claim with most of its minute left as live", async () => {
    cache.set.mockResolvedValue(null);
    cache.get.mockResolvedValue("processing");
    cache.ttl.mockResolvedValue(58);

    const { res } = await deliver();

    expect(res.status).toHaveBeenCalledWith(200);
  });

  it("answers 200 to a redelivery of an event that already finished", async () => {
    cache.set.mockResolvedValue(null);
    cache.get.mockResolvedValue("processed");

    const { res } = await deliver();

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({ received: true });
    // A finished event has a day of TTL left, which says nothing about a claim.
    expect(cache.ttl).not.toHaveBeenCalled();
  });

  it("answers 200 when the finished branch queued the payment instead of closing it", async () => {
    cache.set.mockResolvedValue(null);
    cache.get.mockResolvedValue("needs-reconciliation");

    const { res } = await deliver();

    expect(res.status).toHaveBeenCalledWith(200);
  });

  // The claim expired between the SET NX and the read: the attempt that held it
  // is gone and nothing says how long ago. Answering 200 here would be the same
  // silent drop this whole check exists to prevent.
  it("answers 500 when the claim is gone but nothing has finished the event", async () => {
    cache.set.mockResolvedValue(null);
    cache.get.mockResolvedValue(null);

    const { res } = await deliver();

    expect(res.status).toHaveBeenCalledWith(500);
  });

  it("answers 500 when the claim cannot be read at all", async () => {
    cache.set.mockResolvedValue(null);
    cache.get.mockRejectedValue(new Error("redis is down"));

    const { res } = await deliver();

    expect(res.status).toHaveBeenCalledWith(500);
  });
});

describe("a delivery that takes the claim", () => {
  it("writes its own start time into the claim, so the next delivery can age it", async () => {
    cache.set.mockResolvedValue("OK");
    db.orders.findMany.mockRejectedValue(new Error("mongo is down"));

    const { next } = await deliver();

    const [, owner] = cache.set.mock.calls[0];
    expect(cache.set).toHaveBeenCalledWith(EVENT_KEY, owner, "EX", 60, "NX");
    expect(JSON.parse(owner)).toMatchObject({ at: NOW, token: expect.any(String) });
    expect(cache.eval).toHaveBeenCalledWith(expect.any(String), 1, EVENT_KEY, owner);
    expect(cache.del).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalled();
  });

  it("does not delete the replacement when the failed delivery's Redis claim expired", async () => {
    let current: string | null = null;
    const newOwner = JSON.stringify({ at: NOW + 60_001, token: "replacement" });
    cache.set.mockImplementationOnce(async (_key: string, owner: string) => {
      current = owner;
      return "OK";
    });
    cache.del.mockImplementationOnce(async () => {
      current = null;
      return 1;
    });
    cache.eval.mockImplementationOnce(async (_lua: string, _count: number, _key: string, owner: string) => {
      if (current !== owner) return 0;
      current = null;
      return 1;
    });
    const error = new Error("order write failed after expiry");
    db.orders.findMany.mockImplementationOnce(async () => {
      // Model the expiry and a second handler's successful SET NX.
      current = newOwner;
      throw error;
    });

    const result = await deliver();

    expect(current).toBe(newOwner);
    expect(cache.del).not.toHaveBeenCalled();
    expect(result.next).toHaveBeenCalledWith(error);
  });

  it("returns the write error even when Redis cannot release the claim", async () => {
    cache.set.mockResolvedValueOnce("OK");
    cache.eval.mockRejectedValueOnce(new Error("Redis unreachable"));
    const error = new Error("order write failed");
    db.orders.findMany.mockRejectedValueOnce(error);

    const result = await deliver();

    expect(result.next).toHaveBeenCalledWith(error);
    expect(result.res.status).not.toHaveBeenCalled();
    expect(cache.eval).toHaveBeenCalledWith(expect.any(String), 1, EVENT_KEY, cache.set.mock.calls[0][1]);
    expect(cache.del).not.toHaveBeenCalled();
  });
});

describe("claimStartedAt", () => {
  it("reads the start time out of the claim value", () => {
    expect(claimStartedAt(JSON.stringify({ at: 1000 }), 60, 5000)).toBe(1000);
  });

  it("ages an old-style claim from the TTL it has left", () => {
    expect(claimStartedAt("processing", 45, 5000)).toBe(5000 - 15_000);
  });

  it("says nothing when neither the value nor the TTL does", () => {
    expect(claimStartedAt(null, 60, 5000)).toBeNull();
    expect(claimStartedAt("processing", null, 5000)).toBeNull();
    expect(claimStartedAt("processing", -2, 5000)).toBeNull();
    expect(claimStartedAt("processed", 86_000, 5000)).toBeNull();
    expect(claimStartedAt("not json", 60, 5000)).toBeNull();
    expect(claimStartedAt(JSON.stringify({ at: "soon" }), 60, 5000)).toBeNull();
  });
});
