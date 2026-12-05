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
