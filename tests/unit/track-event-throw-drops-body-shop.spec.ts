// The shop a storefront event is filed under, when the product read throws.
//
// The handler drops shopId from the copied body fields and sets it only from the
// product row, so a body shopId must not survive on any path - including the path
// that publishes an event without a shop. This is the pairing the patch's own
// specs missed: a throwing read with a shopId in the body. Reintroduce the body
// fallback and these two fail while the rest stay green.

const mockSent: any[] = [];
const mockFindUnique = jest.fn();

jest.mock("@packages/libs/kafka", () => ({
  kafka: {
    producer: () => ({
      connect: async () => undefined,
      send: async (payload: any) => {
        mockSent.push(payload);
      },
    }),
  },
  kafkaEnabled: true,
}));

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { products: { findUnique: (...args: any[]) => mockFindUnique(...args) } },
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

const publishedEvent = () => {
  const send = mockSent[mockSent.length - 1];
  const value = send?.messages?.[0]?.value;
  return typeof value === "string" ? JSON.parse(value) : value;
};

beforeEach(() => {
  mockSent.length = 0;
  mockFindUnique.mockReset();
});

it("drops the body's shop when the product read throws", async () => {
  mockFindUnique.mockRejectedValue(new Error("invalid ObjectId"));
  const res = makeRes();

  await trackEvent(
    {
      user: { id: "throw-with-body-shop" },
      body: {
        action: "product_view",
        productId: "not-an-object-id",
        shopId: "shop-i-never-opened",
      },
    },
    res,
  );

  expect(res.statusCode).toBe(200);
  expect(mockSent).toHaveLength(1);
  // The client's claim must not survive the failed read.
  expect(publishedEvent().shopId).toBeUndefined();
  expect(publishedEvent().productId).toBe("not-an-object-id");
});

it("drops the body's shop on a cart action whose product read throws", async () => {
  mockFindUnique.mockRejectedValue(new Error("invalid ObjectId"));
  const res = makeRes();

  await trackEvent(
    {
      user: { id: "throw-with-body-shop-cart" },
      body: { action: "add_to_cart", productId: "nope", shopId: "another-shop" },
    },
    res,
  );

  expect(res.statusCode).toBe(200);
  expect(mockSent).toHaveLength(1);
  expect(publishedEvent().shopId).toBeUndefined();
});
