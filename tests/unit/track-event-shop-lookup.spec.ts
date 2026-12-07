// The beacon's shop lookup has three outcomes and only one of them refuses the
// event. A product that does not exist answers 400 unknown_product and
// publishes nothing; a read that throws answers 200 and records the event with
// no shop, because a store that cannot answer is not evidence the product is
// gone; and a product that exists with no shop answers 200 with no shop too.
// The middle case is what the second commit on row 528 exists for, and until
// this file nothing measured it: one spec resolved every read and the other
// mocked every read as null, so the throw was never exercised.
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

describe("the beacon's shop lookup", () => {
  it("records the event with no shop when the read throws", async () => {
    mockFindUnique.mockRejectedValue(new Error("store unreachable"));
    const res = makeRes();

    await trackEvent({ user: { id: "lookup-throws" }, body: { action: "product_view", productId: "p-throws" } }, res);

    expect(res.statusCode).toBe(200);
    expect(mockSent).toHaveLength(1);
    expect(publishedEvent().shopId).toBeUndefined();
    expect(publishedEvent().productId).toBe("p-throws");
  });

  it("records the event with no shop when the product exists but has none", async () => {
    mockFindUnique.mockResolvedValue({ shopId: null });
    const res = makeRes();

    await trackEvent({ user: { id: "lookup-no-shop" }, body: { action: "product_view", productId: "p-no-shop" } }, res);

    expect(res.statusCode).toBe(200);
    expect(mockSent).toHaveLength(1);
    expect(publishedEvent().shopId).toBeUndefined();
  });

  it("refuses the event when the product does not exist", async () => {
    mockFindUnique.mockResolvedValue(null);
    const res = makeRes();

    await trackEvent({ user: { id: "lookup-missing" }, body: { action: "product_view", productId: "p-missing" } }, res);

    expect(res.statusCode).toBe(400);
    expect(res.body.code).toBe("unknown_product");
    expect(mockSent).toHaveLength(0);
  });
});
