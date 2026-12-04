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
export const unset = (field: string) => ({
  OR: [{ [field]: null }, { [field]: { isSet: false } }],
});
