// Filters for an optional field that has no value.
//
// On Mongo a field that was never written is absent, not null. Prisma 6 does
// not match `{ field: null }` (or `{ notIn: [...] }`) against an absent field,
// so a plain null filter on an optional column silently matches nothing for
// every row written without it. Checkout writes orders without
// deliveryDisputedAt, refundStatus, recoveryEmailSentAt and others, so the
// filters on them have to accept both forms.
//
// It returns an OR clause. Put it in an AND array so it cannot collide with an
// OR the query already has:  where: { AND: [unset("deliveryDisputedAt")] }
//
// Rule: any filter on an optional column goes through unset(). Write the where
// as an exported pure function and assert its clause shape in
// tests/unit/optional-column-filters.spec.ts. A wrong shape does not throw - it
// matches no rows and the feature silently does nothing, which is how the
// confirmation sweep, the logout bump and the admin resend each shipped dead.
export const unset = (field: string) => ({
  OR: [{ [field]: null }, { [field]: { isSet: false } }],
});

// The same field, held to the value a caller read before it writes.
//
// A write whose figure was computed from a read has to refuse a row that moved between the two,
// and on an optional column that means matching the value the read saw - including the absent
// shape, which a bare `{ field: null }` does not match. A read that saw nothing therefore matches
// either absent form and nothing else: the column being written for the first time is not a change.
export const sameOptionalValueAsRead = (field: string, value: string | null | undefined) =>
  value === null || value === undefined ? unset(field) : { [field]: value };

// For an optional isDeleted (Boolean?): products.isDeleted and shops.isDeleted
// are optional, so older rows have it absent. `isDeleted: false`, `{ not: true }`
// and `NOT: { isDeleted: true }` all skip those rows. Only this two-arm OR keeps
// false and absent rows and drops true. Do not use unset("isDeleted") for it:
// that matches null and absent but misses every row with a plain false.
// Sellers, orders and users have a required isDeleted, where `isSet` is refused;
// see notDeletedRequired below for what that costs.
export const notDeletedOptional = {
  OR: [{ isDeleted: { not: true } }, { isDeleted: { isSet: false } }],
};

// The clause every read of a required isDeleted shares (sellers, orders, users).
//
// It is NOT an absent-field test, and that was measured, not reasoned. Against
// one raw collection holding a row with isDeleted:false, a row with the field
// absent and a row with true:
//
//   Mongo  { isDeleted: { $ne: true } }        -> 2  (false and absent)
//   Prisma where { isDeleted: { not: true } }  -> 1  (only the row with false)
//   Prisma where { NOT: { isDeleted: true } }  -> 1  (only the row with false)
//   Prisma where { isDeleted: null }           -> refused, "Argument isDeleted
//                                                 is missing"
//
// On this client a required Boolean has no filter that matches an absent field:
// `{ not: true }` is not `$ne` once Prisma compiles it, and the two-arm OR used
// for optional columns (`notDeletedOptional` above) is refused on a non-optional
// one, because `isSet` needs an optional field. An earlier version of this
// comment claimed the opposite, that Mongo's $ne semantics carried through to
// the client, and that is the sentence a reader would have trusted.
//
// So a row written before the column existed is invisible to every read that
// uses this clause, and `{ isDeleted: false }` is no worse in that respect - it
// is only less honest, because it says what it does. This constant exists so
// the six sites agree on one definition. The rows themselves need a one-time
// backfill that sets the field where it is absent (the shape of
// scripts/backfill-legacy-defaults.mjs); that has not been run.
export const notDeletedRequired = { isDeleted: { not: true } };

// A seller who still exists and can act: not blocked, not deleted, whatever their
// verification state. The admin's verification queue is made of sellers who are not
// verified yet, so it needs this arm pair without `isVerified` (row 424); written
// here once so the blocked arm is not spelled by hand in another module.
export const liveSellerIs = {
  isBlocked: false,
  ...notDeletedRequired,
};

// A seller a buyer may see: verified, not blocked, not deleted. Spread it into
// `sellers: { is: { ...liveVerifiedSellerIs } }`. One definition because the same
// three arms were written out by hand at four sites and one of them used an
// equality.
export const liveVerifiedSellerIs = {
  isVerified: true,
  ...liveSellerIs,
};

// Adds the not-deleted clause to a where, for any model whose isDeleted is
// optional - products and shops both are. The clause goes into the where's AND
// list, so it cannot collide with an OR the where already has, and the where's
// own keys stay at the top level. An existing AND (array or single object) is
// kept. An undefined where is fine; Prisma rejects an undefined element in an
// AND array, so none is ever put there.
// The return type is spelled out rather than inferred. `where ?? {}` makes the union
// `Record<string, any> | {}`, so the rest element widens to `{}` and the return is inferred as
// `{ AND: any[] }` with no index signature: every caller reading a property off the result - the
// shop readers, the product readers, and a spec pinning a where - is a type error for a key that
// is really there. This drops that collapse and makes the function honest about the object it
// returns. A generic `Omit<T, "AND"> & { AND: any[] }` would keep typos erroring, which is better
// typing and a bigger change than this commit; a wide annotation that is honest about the object
// beats a precise one that needs a redesign to land.
export const withNotDeleted = (where?: Record<string, any>): Record<string, any> => {
  const { AND, ...rest } = where ?? {};
  const existing = AND === undefined ? [] : Array.isArray(AND) ? AND : [AND];
  return { ...rest, AND: [notDeletedOptional, ...existing] };
};

// The products name for the same function: the product readers were written
// against it before the shop readers needed the clause too. One implementation,
// so the two cannot drift.
export const withProductNotDeleted = withNotDeleted;
