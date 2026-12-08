import { withShopAndSellerNames } from "../../apps/order-service/src/utils/withdrawal-queue-names";

// The admin pays from this queue. It carried only ids, and the screen printed the last six
// characters of the shop id, so this asserts the two names that make a row identifiable.
const rows = [
  { id: "w1", shopId: "shop_a", sellerId: "sell_1", amountMinor: 45000 },
  { id: "w2", shopId: "shop_b", sellerId: "sell_2", amountMinor: 18000 },
];

describe("withShopAndSellerNames", () => {
  it("attaches the shop and the seller name to each row", () => {
    const named = withShopAndSellerNames(
      rows,
      [
        { id: "shop_a", name: "Nour Crafts" },
        { id: "shop_b", name: "Cairo Lamps" },
      ],
      [
        { id: "sell_1", name: "Nour" },
        { id: "sell_2", name: "Hassan" },
      ],
    );
    expect(named.map((row) => [row.shopName, row.sellerName])).toEqual([
      ["Nour Crafts", "Nour"],
      ["Cairo Lamps", "Hassan"],
    ]);
  });

  it("keeps every other field of the row untouched", () => {
    const named = withShopAndSellerNames(rows, [{ id: "shop_a", name: "Nour Crafts" }], []);
    expect(named[0].amountMinor).toBe(45000);
    expect(named[0].id).toBe("w1");
    expect(named[0].shopId).toBe("shop_a");
  });

  it("reads null for an id with no match rather than guessing one", () => {
    const named = withShopAndSellerNames(rows, [{ id: "shop_a", name: "Nour Crafts" }], []);
    expect(named[1].shopName).toBeNull();
    expect(named[1].sellerName).toBeNull();
  });

  it("treats a shop row with no name as no name", () => {
    const named = withShopAndSellerNames(rows, [{ id: "shop_a", name: null }], []);
    expect(named[0].shopName).toBeNull();
  });

  it("returns nothing for an empty queue", () => {
    expect(withShopAndSellerNames([], [{ id: "shop_a", name: "Nour" }], [])).toEqual([]);
  });
});
