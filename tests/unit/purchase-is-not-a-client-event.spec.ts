// A purchase is recorded by the order service, not by the browser (row 138).
//
// The beacon endpoint knows a session, not a sale: it is reachable by any signed-in
// buyer, and the product's purchases counter is what the seller's dashboard shows
// and what the recommendation service weighs highest. So the beacon refuses the
// action, and the two consumers that used to act on it do nothing with one - which
// is what keeps a forged or duplicate event from moving a number.
jest.mock("@packages/libs/kafka", () => ({
  kafka: { producer: () => ({ connect: async () => undefined, send: async () => undefined }) },
  kafkaEnabled: false,
}));

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    productAnalytics: { upsert: jest.fn(), updateMany: jest.fn() },
    // The write is a compare-and-swap: read the row, then updateMany filtered on
    // what was read. The mock mirrors the calls the service actually makes.
    userAnalytics: { findUnique: jest.fn(), updateMany: jest.fn(), create: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import { trackEvent } from "../../apps/product-service/src/controllers/track";
import {
  updateProductAnalytics,
  updateUserAnalytics,
} from "../../apps/kafka-service/src/services/analytics.service";

const db = prisma as any;

const makeRes = () => {
  const res: any = { statusCode: 0, body: undefined };
  res.status = (code: number) => {
    res.statusCode = code;
    return res;
  };
  res.json = (body: unknown) => {
    res.body = body;
    return res;
  };
  res.setHeader = () => res;
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
  db.userAnalytics.findUnique.mockResolvedValue({ actions: [], updatedAt: new Date(0) });
  db.userAnalytics.updateMany.mockResolvedValue({ count: 1 });
});

describe("the storefront beacon", () => {
  it("refuses a purchase, because the request cannot attest one", async () => {
    const res = makeRes();

    await trackEvent(
      { user: { id: "buyer-1" }, body: { action: "purchase", productId: "p1" } },
      res,
    );

    expect(res.statusCode).toBe(400);
    expect(res.body.code).toBe("invalid_action");
  });

  it("still records the browsing actions it is for", async () => {
    const res = makeRes();

    await trackEvent(
      { user: { id: "buyer-2" }, body: { action: "product_view", productId: "p1" } },
      res,
    );

    expect(res.statusCode).toBe(200);
  });
});

describe("the analytics consumer", () => {
  it("does not increment a product's purchases from an event", async () => {
    // The counter belongs to the order service, which increments it by the
    // quantity of each line once, from the order it committed. An event that moved
    // it would be a second count of the same sale, or a sale that never happened.
    await updateProductAnalytics({ action: "purchase", productId: "p1", shopId: "s1" });

    expect(db.productAnalytics.upsert).toHaveBeenCalledTimes(1);
    const call = db.productAnalytics.upsert.mock.calls[0][0];
    expect(call.update).not.toHaveProperty("purchases");
    expect(call.create).not.toHaveProperty("purchases", 1);
  });

  it("does not append a purchase to a buyer's action history", async () => {
    await updateUserAnalytics({ action: "purchase", userId: "buyer-1", productId: "p1" });

    expect(db.userAnalytics.updateMany).toHaveBeenCalledTimes(1);
    expect(db.userAnalytics.updateMany.mock.calls[0][0].data.actions).toEqual([]);
  });

  it("does not append a purchase even when the event claims to come from the order service", async () => {
    // The action object this handler builds is {action, productId, shopId} and the
    // event's own `source` is dropped on purpose. That omission is load-bearing: the
    // merge appends a purchase only when the entry says source: "order", so
    // forwarding the event's claim would let any event that says so write a purchase
    // into the buyer's history - which is the hole row 138 closed. A missing field
    // looks like an oversight to the next reader; this is the case that makes adding
    // it cost a red test instead of nothing.
    await updateUserAnalytics({
      action: "purchase",
      source: "order",
      userId: "buyer-1",
      productId: "p1",
      shopId: "s1",
    });

    expect(db.userAnalytics.updateMany).toHaveBeenCalledTimes(1);
    expect(db.userAnalytics.updateMany.mock.calls[0][0].data.actions).toEqual([]);
  });

  it("still appends the actions the beacon does send", async () => {
    await updateUserAnalytics({ action: "add_to_cart", userId: "buyer-1", productId: "p1" });

    const actions = db.userAnalytics.updateMany.mock.calls[0][0].data.actions;
    expect(actions.map((a: any) => a.action)).toEqual(["add_to_cart"]);
  });
});
