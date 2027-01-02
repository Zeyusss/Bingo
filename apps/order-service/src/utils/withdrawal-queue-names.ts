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

/**
 * The queue rows with the names of the two admins a request's history names: who decided it, and who
 * paid it.
 *
 * The row carries the ids - `decidedBy` all along, and `paidBy` from the cut that stopped the pay
 * write overwriting the approver - and an id is not something an operator can act on. This is the
 * admin's own screen, so the names belong on it: "which admin approved and when, which admin paid and
 * when" is the proof a money decision needs a name on, and it is the surface the overwrite damaged.
 *
 * The seller's copy of the same request carries neither: that page is dates and amounts only, and
 * `withdrawalView` has no field for either id. One record, two readers, and this is the reader that
 * gets the names.
 *
 * Pure, and given rows the caller already fetched, so the join is testable without a database. A
 * missing id, or an id with no matching account, reads null rather than a guess: a deleted admin and
 * a lookup that missed are the same absence here.
 */
export const withAdminNames = (
  rows: ReadonlyArray<Record<string, any>>,
  admins: ReadonlyArray<{ id: unknown; name?: string | null }>,
): Array<Record<string, any>> => {
  const names = new Map(admins.map((row) => [String(row.id), row.name ?? null]));
  return rows.map((row) => ({
    ...row,
    decidedByName: row.decidedBy ? names.get(String(row.decidedBy)) ?? null : null,
    paidByName: row.paidBy ? names.get(String(row.paidBy)) ?? null : null,
  }));
};
