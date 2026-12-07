// Who follows a case.
//
// Zeyad's decision (7 Dec): every case has an admin owner, assigned when the case
// opens, picked at random from the admins that exist at that moment. Random
// matters: it spreads the queue with no rotation table and no claim step, and it
// is the platform picking - a buyer choosing from a list of admins would be
// neither random nor a choice a buyer has any basis to make.
//
// The owner is accountability, not authority. Nothing on the money path reads
// this field: the release is the case decision's and the order's refund record's,
// so handing a case to another admin cannot produce a second release.
import { createLogger } from "@packages/libs/logs/structured-logger";

const logger = createLogger("order-service");

/** The admins a case can be given to. Ordered by id so the pool is stable. */
export const adminPool = async (db: any): Promise<string[]> => {
  const admins = await db.users.findMany({
    // The role is the filter; the two flags are read and judged here rather than
    // in the where. An admin who cannot sign in cannot follow a case, and nothing
    // would surface it: the case would sit with an owner who never sees it, so
    // deleted and blocked accounts are out of the pool for the same reason they
    // are out of the queue.
    //
    // The flags are not in the where because users.isDeleted and users.isBlocked
    // are required Booleans with a default, and a default applies when a document
    // is written, not to documents already stored. This client has no filter that
    // matches an absent required field - measured in packages/libs/mongo/unset.ts,
    // and { isDeleted: null } is refused outright - so a clause here silently
    // drops every admin row written before the column existed, and every case
    // would open unowned. Absent means the default, so absent is live.
    where: { role: "admin" },
    select: { id: true, isDeleted: true, isBlocked: true },
    orderBy: { id: "asc" },
  });
  return (admins ?? [])
    .filter((row: any) => row?.isDeleted !== true && row?.isBlocked !== true)
    .map((row: any) => row.id);
};

/**
 * One admin for a new case, at random. No admin at all is a log line and an
 * unowned case, not a failed open: a case with nobody following it is still
 * better than a buyer's case that could not be opened.
 *
 * Assignment is best-effort, and a failed pool read is the same answer as an
 * empty one. The pick runs inside the open transaction, so an unguarded await
 * here would make a buyer's open depend on a users read it never had before this
 * row - and the second failure mode costs a buyer their order rather than their
 * owner.
 */
export const pickCaseOwner = async (
  db: any,
  random: () => number = Math.random,
): Promise<string | null> => {
  let pool: string[];
  try {
    pool = await adminPool(db);
  } catch (error: any) {
    logger.error(
      `Could not read the admin pool to assign a case owner: ${error?.message}. The case opens unowned rather than not opening.`,
    );
    return null;
  }
  if (pool.length === 0) {
    logger.warning(
      "A case opened with no admin account to own it. It is unowned until an admin reassigns it.",
    );
    return null;
  }
  const index = Math.min(pool.length - 1, Math.floor(random() * pool.length));
  return pool[index];
};
