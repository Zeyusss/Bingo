/**
 * The queue rows with the two names an admin needs to know whose money they are releasing.
 *
 * The queue carried only ids, and the screen printed the last six characters of the shop id -
 * so an admin approving a payout could see an amount, a masked wallet and nothing that said
 * whose shop it was. Pure, and given the rows it already fetched, so the join is testable
 * without a database; an id with no matching shop or seller reads null rather than a guess,
 * because a deleted account and a lookup that missed are the same absence here.
 */
export const withShopAndSellerNames = (
  rows: ReadonlyArray<Record<string, any>>,
  shops: ReadonlyArray<{ id: unknown; name?: string | null }>,
  sellers: ReadonlyArray<{ id: unknown; name?: string | null }>,
): Array<Record<string, any>> => {
  const shopNames = new Map(shops.map((row) => [String(row.id), row.name ?? null]));
  const sellerNames = new Map(sellers.map((row) => [String(row.id), row.name ?? null]));
  return rows.map((row) => ({
    ...row,
    shopName: shopNames.get(String(row.shopId)) ?? null,
    sellerName: sellerNames.get(String(row.sellerId)) ?? null,
  }));
};
