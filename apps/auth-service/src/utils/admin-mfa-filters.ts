import { unset } from "@packages/libs/mongo/unset";

// The filters over admin_recovery_codes, as pure functions.
//
// `usedAt` is optional and unwritten until a code is spent, so on Mongo an unused row has
// the field absent rather than null, and a plain `{ usedAt: null }` matches nothing. That
// shape has shipped dead reads before (packages/libs/mongo/unset.ts records three in one
// day), so the clauses are named here and asserted by a case rather than written inline at
// each call site.

/** The one unused row a presented code hashes to, for this account. The account id is in
 * the filter as well as the hash: the hash is already bound to it, and a code copied from
 * one account's row still has to be presented as the account it belongs to. */
export const unusedRecoveryCodeFor = (userId: string, codeHash: string) => ({
  userId,
  codeHash,
  AND: [unset("usedAt")],
});

/** Every unused code of one account: what "how many are left" counts. */
export const unusedRecoveryCodesFor = (userId: string) => ({
  userId,
  AND: [unset("usedAt")],
});
