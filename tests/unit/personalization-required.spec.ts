// Row 314: a product whose personalization is required could be ordered with
// no personalization at all. The storefront refuses to add it to the cart, but
// checkout takes the cart from the request body, so the rule lived only in the
// browser and a crafted request (or a cart saved before the seller ticked the
// box) placed the order anyway. The seller then has nothing to make.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    products: { findMany: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import { resolveCartFromDb } from "../../apps/order-service/src/utils/resolve-cart-pricing";

const db = prisma as any;

// A mug the seller personalises: the buyer must give the text to print.
const personalizedMug = {
  id: "product-1",
  title: "Personalised Mug",
  shopId: "shop-1",
  stock: 10,
  sale_price: 50,
  regular_price: 80,
  discount_codes: [],
  sizes: [] as string[],
  colors: [] as string[],
  personalizationEnabled: true,
  personalizationRequired: true,
};

beforeEach(() => {
  jest.clearAllMocks();
  db.products.findMany.mockResolvedValue([personalizedMug]);
});

describe("required personalization at checkout", () => {
  it("refuses a required-personalization product with no details at all", async () => {
    await expect(
      resolveCartFromDb([{ id: "product-1", quantity: 1 }]),
    ).rejects.toThrow(/Personalised Mug.*personalization/i);
  });

  it("refuses details that are only whitespace", async () => {
    // The storefront trims before it sends, so a request like this is either a
    // stale cart or a hand-written one; either way there is nothing to print.
    await expect(
      resolveCartFromDb([
        { id: "product-1", quantity: 1, personalizationData: { text: "   " } },
      ]),
    ).rejects.toThrow(/personalization/i);
  });

  it("refuses an empty details object", async () => {
    await expect(
      resolveCartFromDb([
        { id: "product-1", quantity: 1, personalizationData: {} },
      ]),
    ).rejects.toThrow(/personalization/i);
  });

  it("takes the order when the details are there, and keeps them on the line", async () => {
    const { cart } = await resolveCartFromDb([
      {
        id: "product-1",
        quantity: 1,
        personalizationData: { text: "Happy birthday, Sara" },
      },
    ]);
    expect(cart[0].personalizationData).toEqual({ text: "Happy birthday, Sara" });
  });

  it("accepts another shape as long as it carries something to print", async () => {
    // The web storefront sends { text }, but the field is free-form JSON and a
    // mobile client is free to name it differently. The rule is that there is
    // something to make, not that the key is spelled "text".
    const { cart } = await resolveCartFromDb([
      {
        id: "product-1",
        quantity: 1,
        personalizationData: { engraving: "S + Z" },
      },
    ]);
    expect(cart[0].personalizationData).toEqual({ engraving: "S + Z" });
  });

  it("does not demand details for a product whose personalization is off", async () => {
    // The seller ticked "required" and later switched personalization off, so
    // the box is never shown. Demanding it would block every sale of the item.
    db.products.findMany.mockResolvedValue([
      { ...personalizedMug, personalizationEnabled: false },
    ]);
    const { cart } = await resolveCartFromDb([{ id: "product-1", quantity: 1 }]);
    expect(cart[0].personalizationData).toBeNull();
  });

  it("does not demand details for an optional personalization", async () => {
    db.products.findMany.mockResolvedValue([
      { ...personalizedMug, personalizationRequired: false },
    ]);
    const { cart } = await resolveCartFromDb([{ id: "product-1", quantity: 1 }]);
    expect(cart[0].personalizationData).toBeNull();
  });
});
