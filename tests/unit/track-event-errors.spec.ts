// The storefront beacon is fire-and-forget, so its failures are the easiest in the tree
// to leave empty - and five of them were: 401, 429 and three 400s answered
// { status: "error" } with nothing a client could show. Kafka is mocked because the
// question here is what the handler answers, not what it publishes.
jest.mock("@packages/libs/kafka", () => ({
  kafka: { producer: () => ({ connect: async () => undefined, send: async () => undefined }) },
  kafkaEnabled: false,
}));

// The handler reads the product's own shop before publishing, so the client is
// never constructed here; every case in this file answers before that read.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { products: { findUnique: async () => null } },
}));

import { trackEvent } from "../../apps/product-service/src/controllers/track";

const makeRes = () => {
  const res: any = { statusCode: 0, body: undefined, headers: {} as Record<string, string> };
  res.status = (code: number) => {
    res.statusCode = code;
    return res;
  };
  res.json = (body: unknown) => {
    res.body = body;
    return res;
  };
  res.setHeader = (name: string, value: string) => {
    res.headers[name.toLowerCase()] = value;
  };
  return res;
};

const expectSentence = (res: any, status: number) => {
  expect(res.statusCode).toBe(status);
  expect(res.body.status).toBe("error");
  expect(typeof res.body.message).toBe("string");
  expect(res.body.message.length).toBeGreaterThan(0);
  expect(typeof res.body.code).toBe("string");
};

describe("trackEvent failures", () => {
  it("answers 401 with a sentence when there is no session", async () => {
    const res = makeRes();
    await trackEvent({}, res);
    expectSentence(res, 401);
    expect(res.body.code).toBe("unauthenticated");
  });

  it("answers 429 with a sentence and Retry-After once the window is full", async () => {
    const req = { user: { id: "beacon-flood" }, body: { action: "product_view" } };
    for (let i = 0; i < 120; i++) {
      const ok = makeRes();
      await trackEvent(req, ok);
      expect(ok.statusCode).toBe(200);
    }
    const limited = makeRes();
    await trackEvent(req, limited);
    expectSentence(limited, 429);
    expect(limited.body.code).toBe("rate_limited");
    expect(limited.headers["retry-after"]).toBe("60");
  });

  it("answers 400 with a sentence when the body is not an object", async () => {
    const res = makeRes();
    await trackEvent({ user: { id: "beacon-body" }, body: "not an object" }, res);
    expectSentence(res, 400);
    expect(res.body.code).toBe("invalid_body");
  });

  it("answers 400 with a sentence when the action is not one it records", async () => {
    const res = makeRes();
    await trackEvent({ user: { id: "beacon-action" }, body: { action: "delete_everything" } }, res);
    expectSentence(res, 400);
    expect(res.body.code).toBe("invalid_action");
  });

  it("answers 400 with a sentence when a field has the wrong type", async () => {
    const res = makeRes();
    await trackEvent({ user: { id: "beacon-field" }, body: { action: "product_view", productId: 7 } }, res);
    expectSentence(res, 400);
    expect(res.body.code).toBe("invalid_field");
  });
});
