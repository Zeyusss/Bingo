import { attachShopFigures } from "../../apps/order-service/src/utils/withdrawal-queue-figures";

const figures = {
  availableMinor: 12000,
  owedMinor: 0,
  heldMinor: 0,
  pendingRequestMinor: 45000,
  refundReservedMinor: 0,
};

describe("attachShopFigures", () => {
  it("attaches the shop's available figure to every row of that shop", () => {
    const rows = [
      { id: "w1", shopId: "shop_a" },
      { id: "w2", shopId: "shop_a" },
    ];
    const out = attachShopFigures(rows, new Map([["shop_a", figures]]));
    expect(out.map((row) => row.availableMinor)).toEqual([12000, 12000]);
  });

  it("carries the shortfall so the screen can say the shop is under zero", () => {
    const out = attachShopFigures(
      [{ id: "w1", shopId: "shop_a" }],
      new Map([["shop_a", { ...figures, availableMinor: 0, owedMinor: 20000 }]]),
    );
    expect(out[0]).toMatchObject({ availableMinor: 0, owedMinor: 20000 });
  });

  it("leaves a shop whose figures could not be read as null, never as zero", () => {
    const out = attachShopFigures([{ id: "w1", shopId: "shop_b" }], new Map([["shop_b", null]]));
    expect(out[0].availableMinor).toBeNull();
    expect(out[0].owedMinor).toBeNull();
  });

  it("leaves a shop missing from the map as null too", () => {
    const out = attachShopFigures([{ id: "w1", shopId: "shop_c" }], new Map());
    expect(out[0].availableMinor).toBeNull();
  });

  it("keeps the rest of the row untouched", () => {
    const out = attachShopFigures(
      [{ id: "w1", shopId: "shop_a", amountMinor: 45000, shopName: "Nour Crafts" }],
      new Map([["shop_a", figures]]),
    );
    expect(out[0]).toMatchObject({ id: "w1", amountMinor: 45000, shopName: "Nour Crafts" });
  });

  it("returns nothing for an empty queue", () => {
    expect(attachShopFigures([], new Map([["shop_a", figures]]))).toEqual([]);
  });
});
