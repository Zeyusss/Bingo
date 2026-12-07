// Who an admin notification is written for, as a rule with no client of its own.
//
// Every admin notification used to resolve its recipient with
// `findFirst({ where: { role: "admin" } })`, which is whichever admin document
// Mongo happens to return first: a different person between calls, and nobody at
// all once that account is deleted or demoted. The row then drops out of every
// admin's list, because that list unions the rows of the admins that exist now.
// And with no admin account the write was skipped silently.
//
// So the recipient is resolved here, in one place, and it is the same admin every
// time: the oldest admin account. One row, not one per admin - the admin list
// already unions every admin's rows, so a row per admin would show the same
// notice several times.
//
// This module imports nothing on purpose. The callers that run outside a request
// - the jobs and the e2e entry - take their client as a parameter, and a module
// that also held a PrismaClient at import time would hand them a second
// connection pool and make every test that imports it open a database.
// `notify/admins` is the same rule plus the module client as its default.
import { ADMIN_ROLE_WHERE, isActiveAdmin } from "./admin-active";

export const adminRecipientId = async (db: any): Promise<string | null> => {
  // The oldest admin decides, and the flags are read rather than filtered in the
  // query: a Prisma predicate on a required field cannot match an admin row
  // written before that field existed, so `isDeleted: false` would drop exactly
  // the oldest rows this rule exists to pick (see isActiveAdmin).
  //
  // If the oldest one can still act, it is the answer and nothing else is read -
  // there is nobody older for the filter to find. Only when it cannot act is the
  // list read, and then the first row that survives the filter is the oldest
  // admin who can receive the notification. A soft-deleted admin keeps its role,
  // so without that second step it wins this pick forever and every admin alert
  // lands in an inbox the admin list no longer unions.
  const oldest = await db.users.findFirst({
    where: ADMIN_ROLE_WHERE,
    select: { id: true, isDeleted: true, isBlocked: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  if (!oldest) return null;
  if (isActiveAdmin(oldest)) return oldest.id;

  const admins = await db.users.findMany({
    where: ADMIN_ROLE_WHERE,
    select: { id: true, isDeleted: true, isBlocked: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  const active = (admins ?? []).filter(isActiveAdmin);
  return active[0]?.id ?? null;
};
