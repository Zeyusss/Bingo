import { AppError } from "@packages/error-handler/index";
import { revokeAllRefreshTokens, type AuthRole } from "./refresh-tokens";

// End every session of an account before the write that has to make them unusable.
//
// A session has two halves and different things end them: revoking the refresh keys
// ends the session itself, and bumping the account's token version ends the access
// tokens already in flight. Only the first is durable. A refresh token mints an
// access token carrying the account's *current* version, so a password change that
// bumps first and revokes second is undone by a failed revoke: the password is
// changed, the version moved, and the session the change was meant to kill
// refreshes straight back in, with the new version on it.
//
// So the revoke comes first and its failure is fatal to the request. When it
// throws, nothing has been written: the password is unchanged and the caller can
// try again. The other way round to fail - the revoke succeeds and the write does
// not - leaves the account logged out with its password unchanged, which is the
// safe side to land on.
export const endAllSessionsOrFail = async (role: AuthRole, id: string) => {
  try {
    await revokeAllRefreshTokens(role, id);
  } catch (error) {
    console.error(
      "Password change refused: the existing sessions could not be ended for",
      role,
      id,
      error instanceof Error ? error.message : "unknown error",
    );
    throw new AppError(
      "Your password was not changed: the sessions that would still be signed in could not be ended. Try again.",
      503,
      true,
      undefined,
      "SESSIONS_NOT_ENDED",
    );
  }
};

// The other half of the same guarantee, for the one window the first half cannot
// close. The revoke scans the refresh keys, and a login that completes between
// that scan and the password write issues a key the scan has already passed; once
// the version has moved, that key mints access tokens carrying the new version,
// so the session it belongs to outlives the password change. The old order
// deleted such a key by accident, by revoking after the write.
//
// So the password paths call this after the write. Best effort on purpose: the
// credential has already changed by then, and failing the request here would
// report a failure for a change that happened. The cost of a failed pass is one
// stray session, which is the state this exists to shrink, not to create.
export const endStraySessionsAfterWrite = async (role: AuthRole, id: string) => {
  try {
    await revokeAllRefreshTokens(role, id);
  } catch (error) {
    console.error(
      "Password changed, but a session created while it was being written could not be ended for",
      role,
      id,
      error instanceof Error ? error.message : "unknown error",
    );
  }
};
