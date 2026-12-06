// Who an admin notification is written for.
//
// Every admin notification used to resolve its recipient with
// `findFirst({ where: { role: "admin" } })`, which is whichever admin document
// Mongo happens to return first: a different person between calls, and nobody at
// all once that account is deleted or demoted. The row then drops out of every
// admin's list, because that list unions the rows of the admins that exist now.
// And with no admin account the write was skipped silently.
//
// So the recipient is resolved here, in one place, and it is the same admin every
// time: the oldest admin account. No admin at all is a log line, not a silent
// skip. One row, not one per admin - the admin list already unions every admin's
// rows, so a row per admin would show the same notice several times. A per-admin
// inbox with its own read state is a product decision, not this.
import prisma from "@packages/libs/prisma";

export interface AdminNotifyLogger {
  error: (message: string) => unknown;
}

// The client is a parameter so the jobs, which take their prisma handle as a
// dependency, resolve the admin through the same rule as everyone else instead
// of reading a second, order-less copy of it against the module client.
export const adminRecipientId = async (db: any = prisma): Promise<string | null> => {
  const admin = await db.users.findFirst({
    where: { role: "admin" },
    select: { id: true },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  return admin?.id ?? null;
};

// The shape the call sites already use (`adminUser?.id`), so a site only swaps
// where the admin comes from.
export const adminRecipient = async (
  logger?: AdminNotifyLogger,
  db: any = prisma,
): Promise<{ id: string } | null> => {
  const id = await adminRecipientId(db);
  if (!id) {
    logger?.error(
      "No admin account exists, so an admin notification was not written.",
    );
    return null;
  }
  return { id };
};
