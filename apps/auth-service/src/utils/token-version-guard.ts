import { unset } from "@packages/libs/mongo/unset";

// The guard on a token-version bump, as a pure function so a test can assert its
// clause shape without a database.
//
// tokenVersion is optional and nothing writes it except this bump, so every
// account that has never logged out stores no field at all - absent, not null.
// Prisma's plain `{ tokenVersion: null }` matches a stored null and no absent
// field, which is how the first version of this guard matched nothing and logout
// only ever revoked the refresh token while the access token kept working.
// unset() accepts both forms.
//
// A row that does carry a version is guarded on the exact value this call read,
// so a password change or another logout that moved it first wins, and this
// write matches nothing rather than writing an older generation back.
export const tokenVersionGuard = (
  row: { tokenVersion?: number | null },
  current: number,
) =>
  row.tokenVersion === null || row.tokenVersion === undefined
    ? unset("tokenVersion")
    : { tokenVersion: current };

// The value a password change writes over the version, as one statement.
//
// The four password paths wrote `(row.tokenVersion ?? 0) + 1`: a number computed
// from a row read before their awaits. Two changes that overlap both compute the
// same next value, and the second write puts the first one back, so one bump is
// lost and the account's version sits one behind the number of changes made to
// it. A lost bump is a session that outlives a change that was meant to end it:
// a login in the gap between the two writes is issued the number the second
// change is about to write, so the second change does not distinguish it from the
// generation it created, and the refresh handler's version check lets it through.
//
// `increment` is computed by the store inside the write, so it cannot be lost:
// two overlapping writes apply one after the other and the field ends two higher.
// It rides in the same update as the password, because a bump written separately
// could fail after the password had already landed - a changed password with the
// old generation still live.
//
// The one shape an increment cannot take is a stored null: Mongo refuses $inc on
// a non-numeric field, and the whole password write would fail with it. Nothing
// in the codebase writes null (this bump writes a number, logout removes the
// field with unset), so a null is legacy data, and it is written as 1 here - the
// first bump turns the field into a number and the shape cannot come back. Two
// changes overlapping on such a row both write 1, which ends the same sessions
// either way: the tokens they were meant to end carry 0 or no version at all.
// A missing row never reaches this function; the handlers return before the write.
export const tokenVersionBump = (row: { tokenVersion?: number | null }) =>
  row.tokenVersion === null ? 1 : { increment: 1 as const };
