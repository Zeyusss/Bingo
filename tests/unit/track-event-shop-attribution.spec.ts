// The shop a storefront event is filed under decides whose dashboard number moves,
// so it must not be a field the client fills in. Kafka is captured rather than
// mocked away here: the question is what the event says, not what the handler answers.
jest.mock("@packages/libs/kafka", () => {
  const sent: any[] = [];
  return {
    __sent: sent,
    kafkaEnabled: true,
    kafka: {
      producer: () => ({
        connect: async () => undefined,
        send: async (args: any) => {
          for (const message of args.messages) sent.push(JSON.parse(message.value));
        },
      }),
    },
  };
});

jest.mock("@packages/libs/prisma", () => {
  const products = { findUnique: jest.fn() };
  return { __esModule: true, default: { products }, __products: products };
});

import { trackEvent } from "../../apps/product-service/src/controllers/track";

const kafkaMock = jest.requireMock("@packages/libs/kafka") as any;
const prismaMock = jest.requireMock("@packages/libs/prisma") as any;
const findProduct = prismaMock.__products.findUnique as jest.Mock;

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

const lastEvent = () => kafkaMock.__sent[kafkaMock.__sent.length - 1];

describe("the shop a storefront event is filed under", () => {
  beforeEach(() => {
    kafkaMock.__sent.length = 0;
    findProduct.mockReset();
  });

  it("files a product view under the product's own shop, not the shop in the body", async () => {
    findProduct.mockResolvedValue({ shopId: "shop-that-sells-it" });
    const res = makeRes();
    await trackEvent(
      {
        user: { id: "buyer-shop-attribution" },
        body: { action: "product_view", productId: "product-1", shopId: "shop-i-never-opened" },
      },
      res
    );

    expect(res.statusCode).toBe(200);
    expect(findProduct).toHaveBeenCalledWith({
      where: { id: "product-1" },
      select: { shopId: true },
    });
    expect(lastEvent().shopId).toBe("shop-that-sells-it");
  });

  it("files a cart action under the product's own shop too", async () => {
    findProduct.mockResolvedValue({ shopId: "shop-that-sells-it" });
    const res = makeRes();
    await trackEvent(
      {
        user: { id: "buyer-cart-attribution" },
        body: { action: "add_to_cart", productId: "product-2", shopId: "another-shop" },
      },
      res
    );

    expect(res.statusCode).toBe(200);
    expect(lastEvent().shopId).toBe("shop-that-sells-it");
  });

  it("records nothing for a product that does not exist", async () => {
    findProduct.mockResolvedValue(null);
    const res = makeRes();
    await trackEvent(
      {
        user: { id: "buyer-unknown-product" },
        body: { action: "product_view", productId: "no-such-product", shopId: "shop-x" },
      },
      res
    );

    expect(res.statusCode).toBe(400);
    expect(res.body.code).toBe("unknown_product");
    expect(kafkaMock.__sent).toHaveLength(0);
  });

  it("publishes no shop for a product view that names one but no product", async () => {
    const res = makeRes();
    await trackEvent(
      {
        user: { id: "buyer-view-no-product" },
        body: { action: "product_view", shopId: "shop-i-never-opened" },
      },
      res
    );

    expect(res.statusCode).toBe(200);
    expect(lastEvent().shopId).toBeUndefined();
    expect(findProduct).not.toHaveBeenCalled();
  });

  it("publishes no shop for a cart action that names one but no product", async () => {
    const res = makeRes();
    await trackEvent(
      {
        user: { id: "buyer-cart-no-product" },
        body: { action: "add_to_cart", shopId: "shop-i-never-opened" },
      },
      res
    );

    expect(res.statusCode).toBe(200);
    expect(lastEvent().shopId).toBeUndefined();
  });

  it("still accepts a shop_visit, which carries no product to check the shop against", async () => {
    const res = makeRes();
    await trackEvent(
      { user: { id: "buyer-shop-visit" }, body: { action: "shop_visit", shopId: "shop-opened" } },
      res
    );

    expect(res.statusCode).toBe(200);
    expect(lastEvent().shopId).toBe("shop-opened");
  });

  it("still refuses a shopId that is not a string", async () => {
    const res = makeRes();
    await trackEvent(
      { user: { id: "buyer-bad-shop" }, body: { action: "shop_visit", shopId: 42 } },
      res
    );

    expect(res.statusCode).toBe(400);
    expect(res.body.code).toBe("invalid_field");
  });
});
