import {
  withAdminNames,
  withShopAndSellerNames,
} from "../../apps/order-service/src/utils/withdrawal-queue-names";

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

// The two admins behind a request's history.
//
// The row carried the ids and the screen printed neither, so "Approved" had no name behind it on the
// screen that releases money - and the pay write used to overwrite the approver's id with the
// payer's, which is why the second name has a column of its own now. These cases pin the join and the
// two absences it has to survive: an id nobody matches, and no id at all.
describe("withAdminNames", () => {
  const decided = [
    { id: "w1", status: "approved", decidedBy: "admin_a", paidBy: null },
    { id: "w2", status: "paid", decidedBy: "admin_a", paidBy: "admin_b" },
    { id: "w3", status: "pending", decidedBy: null, paidBy: null },
  ];
  const admins = [
    { id: "admin_a", name: "Nour" },
    { id: "admin_b", name: "Hassan" },
  ];

  it("names the admin who decided and the one who paid, separately", () => {
    const named = withAdminNames(decided, admins);
    expect(named.map((row) => [row.decidedByName, row.paidByName])).toEqual([
      ["Nour", null],
      ["Nour", "Hassan"],
      [null, null],
    ]);
  });

  it("reads null for an admin account that is gone, rather than printing the id", () => {
    const named = withAdminNames([{ id: "w4", decidedBy: "admin_gone", paidBy: "admin_gone" }], admins);
    expect(named[0].decidedByName).toBeNull();
    expect(named[0].paidByName).toBeNull();
  });

  it("adds no name to a row that names no admin, so the seller's copy cannot gain one", () => {
    // The seller's list never passes through this join. The case states the property anyway: a row
    // with no admin id comes out with two nulls, so a caller that wired this into the wrong payload
    // would still publish no name.
    const named = withAdminNames([{ id: "w5", amountMinor: 45000 }], admins);
    expect(named[0].decidedByName).toBeNull();
    expect(named[0].paidByName).toBeNull();
    expect(named[0].amountMinor).toBe(45000);
  });

  it("keeps every other field of the row untouched", () => {
    const named = withAdminNames(decided, admins);
    expect(named[1]).toMatchObject({ id: "w2", status: "paid", decidedBy: "admin_a", paidBy: "admin_b" });
  });
});
