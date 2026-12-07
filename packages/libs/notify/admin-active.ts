// Who counts as an admin who can still act: the role, and nothing else in the
// query.
//
// users.isDeleted and users.isBlocked are required booleans, and Prisma's Mongo
// connector will not return a document that does not carry a required field,
// whatever the operator. Measured against a real replica set with three admin
// rows - one written before the columns existed, one with both false, one
// isDeleted:true - role-only returns all three, while `isDeleted: false`,
// `isDeleted: { not: true }` and `NOT: [{ isDeleted: true }]` each return the
// same one row. A raw aggregation with `$ne: true` does match the row without
// the flags, so the operator is not the problem: the connector is. Only a query
// that never names the field reaches that row, which is why the query is
// role-only and the flags are applied in code.
// scripts/backfill-legacy-defaults.mjs documents the same limit for other
// collections.
//
// A row with the flags absent reads as active, which is what the column defaults
// would have said about it.
//
// It lives here, in a module that imports nothing, because both the recipient
// rule in ./admin-recipient and the digests in order-service apply it, and the
// digests are imported by specs that hand them a fake client - so the definition
// cannot sit beside a module-level PrismaClient.
export const ADMIN_ROLE_WHERE = { role: "admin" as const };

export const isActiveAdmin = (user: { isDeleted?: boolean | null; isBlocked?: boolean | null }) =>
  !user.isDeleted && !user.isBlocked;
