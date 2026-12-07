// Who an admin notification is written for. The rule lives in ./admin-recipient,
// which imports nothing, so the jobs can apply it to the client they were given
// without this module's PrismaClient coming along. This file is that rule plus
// the module client as the default for the call sites that have no handle.
import prisma from "@packages/libs/prisma";
import { adminRecipientId as resolveAdminRecipientId } from "./admin-recipient";

export interface AdminNotifyLogger {
  error: (message: string) => unknown;
}

// The client is a parameter so the jobs, which take their prisma handle as a
// dependency, resolve the admin through the same rule as everyone else instead
// of reading a second, order-less copy of it against the module client.
export const adminRecipientId = async (db: any = prisma): Promise<string | null> =>
  resolveAdminRecipientId(db);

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
