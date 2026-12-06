// resolveCartFromDb: DB price resolution plus the per-line extras caps.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    products: { findMany: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import {
  resolveCartFromDb,
  revalidateSessionTotal,
  serializeCartForSessionCompare,
  PersonalizationRequiredAtConfirmError,
} from "../../apps/order-service/src/utils/resolve-cart-pricing";

const db = prisma as any;

const product = {
  id: "product-1",
  title: "Mug",
  shopId: "shop-1",
  stock: 10,
  sale_price: 50,
  regular_price: 80,
  discount_codes: [],
  sizes: [] as string[],
  colors: [] as string[],
};

// A shirt: one product, two sizes and two colours.
const shirt = { ...product, title: "Shirt", sizes: ["M", "L"], colors: ["blue", "red"] };

beforeEach(() => {
  jest.clearAllMocks();
  db.products.findMany.mockResolvedValue([product]);
});

describe("resolveCartFromDb", () => {
  it("resolves DB prices and computes the subtotal", async () => {
    const { cart, subtotal } = await resolveCartFromDb([
      { id: "product-1", quantity: 2 },
    ]);
    expect(cart[0].sale_price).toBe(50);
    expect(subtotal).toBe(100);
  });

  it("charges the regular price when a stale sale price is above it", async () => {
    // A row left behind by a lowered regular price: 100 in sale_price, 80 regular.
    db.products.findMany.mockResolvedValue([{ ...product, sale_price: 100, regular_price: 80 }]);
    const { cart, subtotal } = await resolveCartFromDb([{ id: "product-1", quantity: 1 }]);
    expect(cart[0].sale_price).toBe(80);
    expect(subtotal).toBe(80);
  });

  it("keeps the options the product offers, and builds the key from them", async () => {
    db.products.findMany.mockResolvedValue([shirt]);
    const { cart } = await resolveCartFromDb([
      {
        id: "product-1",
        quantity: 1,
        selectedOptions: { color: "blue", size: "M" },
        personalizationData: { text: "Happy birthday", instructions: "gift wrap" },
      },
    ]);
    expect(cart[0].selectedOptions).toEqual({ color: "blue", size: "M" });
    expect(cart[0].variantKey).toBe("color=blue|size=M");
  });

  it("refuses a forged size instead of ordering it", async () => {
    // The cart add path validates, but checkout takes the cart from the request
    // body, so a crafted request can name anything. It is refused with the
    // cart's own message, not turned into an option-less order.
    db.products.findMany.mockResolvedValue([shirt]);
    await expect(
      resolveCartFromDb([
        {
          id: "product-1",
          quantity: 1,
          selectedOptions: { color: "blue", size: "Banana" },
        },
      ]),
    ).rejects.toThrow(/"Banana" is not an available size/);
  });

  it("refuses a size the product used to offer", async () => {
    // The buyer picked M from a page that is now stale: the seller removed it.
    db.products.findMany.mockResolvedValue([
      { ...shirt, sizes: ["L"], colors: ["blue"] },
    ]);
    await expect(
      resolveCartFromDb([
        {
          id: "product-1",
          quantity: 1,
          selectedOptions: { color: "blue", size: "M" },
        },
      ]),
    ).rejects.toThrow(/"M" is not an available size/);
  });

  it("refuses a sized product with no size chosen", async () => {
    // An order for a sized product with no size is the silent-wrong-ship case.
    db.products.findMany.mockResolvedValue([shirt]);
    await expect(
      resolveCartFromDb([{ id: "product-1", quantity: 1 }]),
    ).rejects.toThrow(/Choose a color for this product/);
  });

  it("ignores a client-sent variantKey that the options do not produce", async () => {
    db.products.findMany.mockResolvedValue([shirt]);
    const { cart } = await resolveCartFromDb([
      {
        id: "product-1",
        quantity: 1,
        variantKey: "size=Banana",
        selectedOptions: { color: "blue", size: "M" },
      },
    ]);
    expect(cart[0].variantKey).toBe("color=blue|size=M");
  });

  it("refuses options the product does not have", async () => {
    // No sizes or colours on this product, and a 3000-char blob is not an
    // option: the checkout stops instead of ordering a line the buyer did not
    // configure.
    await expect(
      resolveCartFromDb([
        { id: "product-1", quantity: 1, selectedOptions: { blob: "x".repeat(3000) } },
      ]),
    ).rejects.toThrow(/Unknown option "blob"/);
  });

  // Row 314: personalizationRequired was a storefront rule only. These prove the
  // resolver refuses a line without the text, which both order-creating paths
  // (card session and cash on delivery) go through.
  describe("when the product requires personalization", () => {
    const personalised = { ...product, personalizationEnabled: true, personalizationRequired: true };
    const line = (personalizationData: unknown) => [{ id: "product-1", quantity: 1, personalizationData }];

    beforeEach(() => {
      db.products.findMany.mockResolvedValue([personalised]);
    });

    it("refuses a line that carries no personalization", async () => {
      await expect(resolveCartFromDb(line(undefined))).rejects.toThrow(/personalization details/);
      await expect(resolveCartFromDb(line(null))).rejects.toThrow(/personalization details/);
    });

    it("refuses a line whose text is empty or blank", async () => {
      await expect(resolveCartFromDb(line({ text: "" }))).rejects.toThrow(/personalization details/);
      await expect(resolveCartFromDb(line({ text: "   " }))).rejects.toThrow(/personalization details/);
      await expect(resolveCartFromDb(line({ instructions: "gift wrap" }))).rejects.toThrow(/personalization details/);
      await expect(resolveCartFromDb(line({ text: 5 }))).rejects.toThrow(/personalization details/);
    });

    it("takes a line that carries the text", async () => {
      const { cart } = await resolveCartFromDb(line({ text: "Happy birthday" }));
      expect(cart[0].personalizationData).toEqual({ text: "Happy birthday" });
    });

    it("refuses at confirm when the field became required after the session was created", async () => {
      // The session was created while the product did not require text, and the
      // seller turned it on since. The last step is where that has to stop: the
      // buyer goes back to the cart rather than the order landing unmakeable.
      await expect(
        revalidateSessionTotal({ cart: line(null) as any, totalAmount: 50 }),
      ).rejects.toBeInstanceOf(PersonalizationRequiredAtConfirmError);
    });

    it("says which product at confirm, so the buyer knows what to fill in", async () => {
      await expect(
        revalidateSessionTotal({ cart: line(null) as any, totalAmount: 50 }),
      ).rejects.toThrow(/Mug needs your personalization details/);
    });

    it("says where the details go, because the cart page has no field for them", async () => {
      await expect(
        revalidateSessionTotal({ cart: line(null) as any, totalAmount: 50 }),
      ).rejects.toThrow(/Add them on the product page and check out again/);
    });

    it("passes at confirm when the line carries the text", async () => {
      await expect(
        revalidateSessionTotal({
          cart: line({ text: "Happy birthday" }) as any,
          totalAmount: 50,
        }),
      ).resolves.toBeUndefined();
    });

    it("does not refuse at confirm when the product does not require it", async () => {
      db.products.findMany.mockResolvedValue([
        { ...product, personalizationEnabled: true, personalizationRequired: false },
      ]);

      await expect(
        revalidateSessionTotal({ cart: line(null) as any, totalAmount: 50 }),
      ).resolves.toBeUndefined();
    });

    it("leaves a product that only offers personalization alone", async () => {
      db.products.findMany.mockResolvedValue([{ ...product, personalizationEnabled: true, personalizationRequired: false }]);
      await expect(resolveCartFromDb(line(null))).resolves.toBeDefined();
    });

    it("leaves a product that does not offer it alone, even with the flag stale", async () => {
      // Nowhere to type, so the requirement cannot bind.
      db.products.findMany.mockResolvedValue([{ ...product, personalizationEnabled: false, personalizationRequired: true }]);
      await expect(resolveCartFromDb(line(null))).resolves.toBeDefined();
    });
  });

  it("rejects oversized personalizationData", async () => {
    await expect(
      resolveCartFromDb([
        { id: "product-1", quantity: 1, personalizationData: { blob: "x".repeat(5000) } },
      ]),
    ).rejects.toThrow(/too large/);
  });

  it("refuses selectedOptions that are not an object", async () => {
    await expect(
      resolveCartFromDb([
        { id: "product-1", quantity: 1, selectedOptions: "just a string" },
      ]),
    ).rejects.toThrow(/Selected options must be an object/);
  });
  it("resolves two sizes of one product as two lines", async () => {
    // The guard used to compare the number of distinct product ids with the
    // number of lines, so a shirt in M and L was refused as an invalid id.
    db.products.findMany.mockResolvedValue([shirt]);
    const { cart, subtotal } = await resolveCartFromDb([
      { id: "product-1", quantity: 1, selectedOptions: { color: "blue", size: "M" } },
      { id: "product-1", quantity: 2, selectedOptions: { color: "blue", size: "L" } },
    ]);

    expect(cart).toHaveLength(2);
    expect(cart.map((line) => line.variantKey)).toEqual([
      "color=blue|size=M",
      "color=blue|size=L",
    ]);
    expect(subtotal).toBe(150);
  });

  it("still refuses the same line sent twice", async () => {
    db.products.findMany.mockResolvedValue([shirt]);
    await expect(
      resolveCartFromDb([
        { id: "product-1", quantity: 1, selectedOptions: { color: "blue", size: "M" } },
        { id: "product-1", quantity: 1, selectedOptions: { color: "blue", size: "M" } },
      ]),
    ).rejects.toThrow(/same item is in the cart twice/i);
  });

  it("checks stock against the total the cart asks for, not per line", async () => {
    // Two sizes of a product with 3 in stock: 2 + 2 passes line by line.
    db.products.findMany.mockResolvedValue([{ ...shirt, stock: 3 }]);

    await expect(
      resolveCartFromDb([
        { id: "product-1", quantity: 2, selectedOptions: { color: "blue", size: "M" } },
        { id: "product-1", quantity: 2, selectedOptions: { color: "blue", size: "L" } },
      ]),
    ).rejects.toThrow(/Only 3 available/);
  });

  it("counts the units the buyer already holds at the summed level", async () => {
    // A buyer re-checking out the cart they already hold: 3 in stock, 2 held
    // by their own replaced session, 4 wanted across two sizes. Without the
    // held units this fails on stock the buyer owns.
    db.products.findMany.mockResolvedValue([{ ...shirt, stock: 3 }]);

    await expect(
      resolveCartFromDb(
        [
          { id: "product-1", quantity: 2, selectedOptions: { color: "blue", size: "M" } },
          { id: "product-1", quantity: 2, selectedOptions: { color: "blue", size: "L" } },
        ],
        { ownHeld: new Map([["product-1", 2]]) },
      ),
    ).resolves.toBeTruthy();

    await expect(
      resolveCartFromDb([
        { id: "product-1", quantity: 2, selectedOptions: { color: "blue", size: "M" } },
        { id: "product-1", quantity: 2, selectedOptions: { color: "blue", size: "L" } },
      ]),
    ).rejects.toThrow(/Only 3 available/);
  });

  it("treats a missing variantKey as the option-less line", async () => {
    const { cart } = await resolveCartFromDb([{ id: "product-1", quantity: 1 }]);
    expect(cart[0].variantKey).toBe("");
  });
});

describe("serializeCartForSessionCompare", () => {
  const line = (variantKey: string, quantity: number) => ({
    id: "product-1",
    title: "Shirt",
    shopId: "shop-1",
    quantity,
    sale_price: 50,
    regular_price: 80,
    discount_codes: [],
    selectedOptions: {},
    personalizationData: null,
    variantKey,
  });

  it("keeps two sizes of one product in a stable order", async () => {
    const forward = serializeCartForSessionCompare([
      line("size=M", 1),
      line("size=L", 2),
    ]);
    const backward = serializeCartForSessionCompare([
      line("size=L", 2),
      line("size=M", 1),
    ]);

    expect(forward).toBe(backward);
  });

  it("stops comparing equal once the personalization text is added", async () => {
    // The 409 at the confirm step is escapable because of this comparison: the
    // buyer adds the text on the product page, the cart no longer matches the
    // stored session, and the stale session is replaced rather than reused. If
    // personalizationData leaves the comparison, that refusal becomes a loop.
    const before = serializeCartForSessionCompare([line("", 1)]);
    const after = serializeCartForSessionCompare([
      { ...line("", 1), personalizationData: { text: "Happy birthday" } },
    ]);

    expect(after).not.toBe(before);
  });

  it("compares a cart stored before variants existed equal to itself", async () => {
    // The stored session cart has no variantKey at all; the fresh resolve of
    // the same cart carries "". The two have to match, or every checkout that
    // started before the deploy is told the price changed.
    const stored = [
      {
        id: "product-1",
        title: "Shirt",
        shopId: "shop-1",
        quantity: 1,
        sale_price: 50,
        regular_price: 80,
        discount_codes: [],
        selectedOptions: {},
        personalizationData: null,
      } as any,
    ];

    expect(serializeCartForSessionCompare(stored)).toBe(
      serializeCartForSessionCompare([line("", 1)]),
    );
  });

  // The cases below guard the pricing path itself: what a cart is allowed to
  // contain, and what the buyer is charged when it is. They were not covered
  // before, so a change to the resolver could have altered any of them
  // silently.
  it("rejects an empty cart", async () => {
    await expect(resolveCartFromDb([])).rejects.toThrow(/empty or invalid/);
  });

  it("rejects the same product twice instead of charging one of the lines", async () => {
    // Two lines with one id would resolve to two lines and one price each,
    // with no way to tell which quantity the stock check used.
    await expect(
      resolveCartFromDb([
        { id: "product-1", quantity: 1 },
        { id: "product-1", quantity: 2 },
      ]),
    ).rejects.toThrow(/The same item is in the cart twice/);
  });

  it("rejects a quantity that is not a whole number of at least one", async () => {
    for (const quantity of [0, -1, 1.5, NaN]) {
      await expect(
        resolveCartFromDb([{ id: "product-1", quantity }]),
      ).rejects.toThrow(/Invalid quantity for product Mug/);
    }
  });

  it("rejects a quantity above the stock left", async () => {
    await expect(
      resolveCartFromDb([{ id: "product-1", quantity: 11 }]),
    ).rejects.toThrow(/Insufficient stock for Mug. Only 10 available./);
  });

  it("rejects a product that is not in the catalogue", async () => {
    await expect(
      resolveCartFromDb([{ id: "product-9", quantity: 1 }]),
    ).rejects.toThrow(/unavailable or does not exist/);
  });

  it("measures the extras cap in UTF-8 bytes, not characters", async () => {
    // The cap is 4,096 bytes. Arabic is two bytes per character, so 2,050
    // characters is 4,100 bytes: over the cap, while a character count would put
    // it comfortably under it.
    const arabic = "\u0645\u0631\u062d\u0628\u0627".repeat(410);
    expect(arabic.length).toBe(2050);
    await expect(
      resolveCartFromDb([
        { id: "product-1", quantity: 1, personalizationData: { note: arabic } },
      ]),
    ).rejects.toThrow(/too large/);

    // Under the cap it goes through untouched.
    const short = "\u0645\u0631\u062d\u0628\u0627".repeat(100);
    const { cart } = await resolveCartFromDb([
      { id: "product-1", quantity: 1, personalizationData: { note: short } },
    ]);
    expect(cart[0].personalizationData).toEqual({ note: short });
  });
});
