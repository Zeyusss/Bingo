import bcrypt from "bcryptjs";

/**
 * One cost for every password hash in this service: registration, reset, change
 * password, and the dummy a login compares against when there is no account.
 * They have to agree. bcrypt.compare spends the cost of the hash it is handed,
 * so a dummy at one cost and a stored hash at another is a stopwatch: the miss
 * comes out about 4x faster or slower than the real thing and says whether the
 * address has an account.
 *
 * 10 is the cost registration and the reset routes already wrote, so every
 * existing row is already there except the ones the change-password route
 * rewrote at 12. Those converge on the owner's next sign-in (see below) instead
 * of a migration that would need the plaintext.
 */
export const PASSWORD_HASH_COST = 10;

export const hashPassword = (plain: string) =>
  bcrypt.hash(plain, PASSWORD_HASH_COST);

export const passwordHashCost = (hash: string) => bcrypt.getRounds(hash);

/**
 * Rewrites a stored hash that was written at another cost, the first time the
 * owner signs in with the password that hash holds. Only the password column is
 * touched: the session generation is left alone, because this is the same
 * session that just proved itself.
 *
 * The caller's save must write only while the row still holds the hash this call
 * read (an updateMany guarded on the password column), and it must run after the
 * account has been found usable: a login racing a password change must not put
 * the old password back, and nothing is written on behalf of an account that is
 * not being let in.
 */
export const rehashPasswordOnLogin = async (
  storedHash: string,
  plain: string,
  save: (hash: string) => Promise<unknown>,
): Promise<boolean> => {
  try {
    if (passwordHashCost(storedHash) === PASSWORD_HASH_COST) return false;
    await save(await hashPassword(plain));
    return true;
  } catch {
    // A failed re-hash must not fail a login the password just proved.
    return false;
  }
};
