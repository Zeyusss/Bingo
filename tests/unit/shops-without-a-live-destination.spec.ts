// The shops that cannot withdraw at all, driven over a fake database that hands back rows the way
// the collection holds them - `archivedAt` absent on a live row, a date on an archived one - so the
// filter that decides "live" is the code's own and not the fake's.
//
// The module reads its balances through `shopWalletFigures`, which imports the Prisma client at
// module load; every case here injects its own figures, so the client is only stubbed to let the
// import resolve.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));

import { shopsWithoutALiveDestination } from "../../apps/order-service/src/utils/shops-without-a-live-destination";

type Row = { shopId: string; type: string; isDefault?: boolean; archivedAt?: Date | null };

const db = (options: {
  shops: Array<{ id: string; name: string; sellerId: string; isDeleted?: boolean }>;
  /** Every destination row, archived ones included, as the collection holds them. */
  rows: Row[];
}) => ({
  seller_payout_methods: {
    // The fake does not interpret the selection at all: it answers every row it holds, and the
    // module's own filter decides which of them are live. A fake that branched on the where clause
    // would be proving itself.
    findMany: jest.fn(async () => options.rows.map((row) => ({ ...row }))),
  },
  shops: { findMany: jest.fn(async () => options.shops) },
});

const figuresOf = (balances: Record<string, number>) => async (shopId: string) => {
  if (!(shopId in balances)) throw new Error(`no figures for ${shopId}`);
  return { availableMinor: balances[shopId] };
};

it("selects the shop whose every destination is retired, and the shop with none saved", async () => {
  const read = await shopsWithoutALiveDestination(
    db({
      shops: [
        { id: "shop-retired", name: "Retired Rail Shop", sellerId: "seller-1" },
        { id: "shop-none", name: "Nothing Saved Shop", sellerId: "seller-2" },
        { id: "shop-live", name: "Live Shop", sellerId: "seller-3" },
      ],
      rows: [
        // No `archivedAt` key at all: that is what a live row looks like in this collection.
        { shopId: "shop-retired", type: "stripe_connect", isDefault: true },
        { shopId: "shop-live", type: "paymob_wallet", isDefault: true },
      ],
    }),
    { figures: figuresOf({ "shop-retired": 25000, "shop-none": 10000, "shop-live": 50000 }) },
  );

  expect(read.rows.map((row) => [row.shopId, row.state])).toEqual([
    ["shop-retired", "all_retired"],
    ["shop-none", "none_saved"],
  ]);
  // The default is carried as a detail, and only where it is retired.
  expect(read.rows[0].defaultRetired).toBe(true);
  expect(read.rows[0].destinationCount).toBe(1);
  expect(read.rows[1].defaultRetired).toBe(false);
  expect(read.rows[1].destinationCount).toBe(0);
  expect(read.count).toBe(2);
});

it("does not select a shop whose default is retired but which holds a live destination", async () => {
  // The case that proves the selector is the block and not the default: this shop's preference
  // points at a dead rail and it still has a way out, so it is not stuck and listing it would tell
  // an admin to fix a shop that is not broken.
  const read = await shopsWithoutALiveDestination(
    db({
      shops: [{ id: "shop-both", name: "Two Rails Shop", sellerId: "seller-1" }],
      rows: [
        { shopId: "shop-both", type: "stripe_connect", isDefault: true },
        { shopId: "shop-both", type: "paymob_wallet" },
      ],
    }),
    { figures: figuresOf({ "shop-both": 90000 }) },
  );

  expect(read.rows).toEqual([]);
  expect(read.count).toBe(0);
});

it("does not count an archived destination as a way out", async () => {
  // `archivedAt` is an optional column and nothing writes `null` to it, so a live row carries the
  // field absent. A where clause on `archivedAt: null` would match no row at all, which is the
  // shape that made every shop in the tree a candidate; this case pins the filter that replaced
  // it: the one live-type row here is archived, so the shop is still stuck.
  const dbRead = db({
    shops: [{ id: "shop-archived", name: "Archived Shop", sellerId: "seller-1" }],
    rows: [
      { shopId: "shop-archived", type: "stripe_connect" },
      { shopId: "shop-archived", type: "paymob_wallet", archivedAt: new Date("2026-12-01T00:00:00Z") },
    ],
  });
  const read = await shopsWithoutALiveDestination(dbRead, {
    figures: figuresOf({ "shop-archived": 7000 }),
  });

  expect(read.rows.map((row) => [row.shopId, row.state, row.destinationCount])).toEqual([
    ["shop-archived", "all_retired", 1],
  ]);
  // What this protects is one field, not the query. The fake answers every row whatever the where
  // says, so the behavioural case above stays green if `archivedAt: null` goes back into the
  // clause - and that clause matches nothing on this collection, because a live row carries the
  // column absent and nothing writes null to it. Narrow on purpose: a shop filter, a type filter
  // or paging is a legitimate way to make this read cheaper, and an assertion that forbade those
  // would be deleted by the first person who did one, taking this protection with it.
  expect(
    (dbRead.seller_payout_methods.findMany as jest.Mock).mock.calls[0][0].where?.archivedAt,
  ).toBeUndefined();
});

it("drops a shop with nothing available, because no money is stuck on the rail", async () => {
  const read = await shopsWithoutALiveDestination(
    db({
      shops: [
        { id: "shop-empty", name: "Empty Shop", sellerId: "seller-1" },
        { id: "shop-held", name: "Stuck Shop", sellerId: "seller-2" },
      ],
      rows: [{ shopId: "shop-held", type: "stripe_connect" }],
    }),
    { figures: figuresOf({ "shop-empty": 0, "shop-held": 4200 }) },
  );

  expect(read.rows.map((row) => row.shopId)).toEqual(["shop-held"]);
});

it("keeps a shop whose balance could not be read, and says the figure is unknown", async () => {
  // Dropping it would hide exactly the shop nobody can see; printing zero would claim a figure
  // nobody read. It sorts last, because it is not ordered as though it held nothing.
  const read = await shopsWithoutALiveDestination(
    db({
      shops: [
        { id: "shop-unread", name: "Unread Shop", sellerId: "seller-1" },
        { id: "shop-known", name: "Known Shop", sellerId: "seller-2" },
      ],
      rows: [
        { shopId: "shop-unread", type: "stripe_connect" },
        { shopId: "shop-known", type: "stripe_connect" },
      ],
    }),
    { figures: figuresOf({ "shop-known": 1000 }) },
  );

  expect(read.rows.map((row) => [row.shopId, row.availableMinor])).toEqual([
    ["shop-known", 1000],
    ["shop-unread", null],
  ]);
  expect(read.count).toBe(2);
});

it("treats a shop with no isDeleted key as live, and drops the deleted ones", async () => {
  // `isDeleted` is an optional Boolean: almost every shop row never carried it, and a
  // `where: { isDeleted: false }` would match none of them. So the read takes every shop and drops
  // the deleted ones here, and a row that never had the field is a live shop rather than a hidden
  // one. The optional-field scan reds on the where clause this replaced.
  const dbRead = db({
    shops: [
      { id: "shop-absent", name: "Never Marked", sellerId: "seller-1" },
      { id: "shop-deleted", name: "Deleted Shop", sellerId: "seller-2", isDeleted: true },
    ],
    rows: [],
  });
  const read = await shopsWithoutALiveDestination(dbRead, {
    figures: figuresOf({ "shop-absent": 5000, "shop-deleted": 5000 }),
  });

  expect(read.rows.map((row) => row.shopId)).toEqual(["shop-absent"]);
  // And the shops read carries no where clause of its own, for the same reason.
  expect((dbRead.shops.findMany as jest.Mock).mock.calls[0][0].where).toBeUndefined();
});

it("counts the whole selection and pages the rows", async () => {
  // The count is what has to be able to say "there are three" when none of the three is in the
  // rows the screen was given.
  const shops = Array.from({ length: 5 }, (_, index) => ({
    id: `shop-${index}`,
    name: `Shop ${index}`,
    sellerId: `seller-${index}`,
  }));
  const balances = Object.fromEntries(shops.map((shop, index) => [shop.id, (index + 1) * 1000]));
  const read = await shopsWithoutALiveDestination(
    db({ shops, rows: [] }),
    { limit: 2, figures: figuresOf(balances) },
  );

  expect(read.rows).toHaveLength(2);
  expect(read.count).toBe(5);
  expect(read.hasMore).toBe(true);
  // Biggest balance first: the money most worth freeing.
  expect(read.rows.map((row) => row.availableMinor)).toEqual([5000, 4000]);
  expect(read.rows[0].state).toBe("none_saved");
});
