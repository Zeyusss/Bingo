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
export const adminRecipientId = async (db: any): Promise<string | null> => {
  const admin = await db.users.findFirst({
    where: { role: "admin" },
    select: { id: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  return admin?.id ?? null;
};
