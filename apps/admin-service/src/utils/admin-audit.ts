import { sendLog } from "@packages/libs/logs/send-logs";
import { reportAuditFailure, writeAuditLog } from "@packages/libs/audit/audit-log";

// Every admin action that changes someone else's account or content leaves an
// entry here. Until now nothing did: a blocked seller, a deleted user or a
// revoked verification left no trace of who did it.
// The vocabulary and the entry shape are shared: the order service takes the money decisions
// (approve, refuse, pay a withdrawal) and cannot import this service's wrapper, so the list and the
// row live in `@packages/libs/audit/admin-action` and both services write into one collection. This
// module keeps the admin service's own request shape and its log-stream copy.
export type { AdminAuditAction, AdminAuditTarget } from "@packages/libs/audit/admin-action";
import {
  adminAuditEntry as sharedAdminAuditEntry,
  type AdminAuditAction,
  type AdminAuditTarget,
} from "@packages/libs/audit/admin-action";

/**
 * The durable row an admin action leaves, as the value `writeAuditLog` takes.
 *
 * Split out from `auditAdminAction` for the one action whose record has to commit WITH
 * the change it describes: a setting that moves money cannot be written in one
 * transaction and recorded in another, because a failed insert would leave the door
 * moved and the trail silent - the exact shape this trail exists to prevent. That caller
 * writes this entry inside its own `prisma.$transaction` with `throwOnFailure`, so a
 * failure aborts the change rather than reporting itself to stderr; every other caller
 * keeps the best-effort behaviour below, where the action has already happened.
 *
 * The row keeps ids and fixed words only: no emails, notes or other free text.
 */
export const adminAuditEntry = (
  req: any,
  action: AdminAuditAction,
  target: AdminAuditTarget,
  metadata: Record<string, any> = {},
) =>
  // This service's admin arrives on `req.user`; the shared builder takes the id and the request id
  // it needs and nothing about which service is calling.
  sharedAdminAuditEntry(
    { id: req?.user?.id ?? null, requestId: req?.requestId },
    action,
    target,
    metadata,
  );

/**
 * The log stream's copy of an admin action, best effort by construction.
 *
 * It never throws: a logging outage must not turn a successful block or deletion into a
 * 500 the admin retries, and the reporter cannot throw either, so a dead stderr does not
 * become that 500. A caller that writes the durable row inside a transaction calls this
 * AFTER it commits - a copy sent from inside a transaction that then aborts would
 * announce an action the record does not have.
 */
export const sendAdminAuditCopy = async (
  req: any,
  action: AdminAuditAction,
  target: AdminAuditTarget,
  metadata: Record<string, any> = {},
): Promise<void> => {
  const adminId = req?.user?.id ?? null;
  try {
    await sendLog({
      type: "info",
      message: `Admin action: ${action}`,
      source: "admin-service",
      requestId: req?.requestId,
      userId: adminId ?? undefined,
      metadata: {
        action,
        adminId,
        targetType: target.type,
        targetId: target.id,
        targetLabel: target.label ?? null,
        ...metadata,
      },
    });
  } catch (error) {
    // The action already happened. The label says which half failed: the row is
    // written, only the copy is lost.
    reportAuditFailure("Failed to send the audit log copy", action, error);
  }
};

export const auditAdminAction = async (
  req: any,
  action: AdminAuditAction,
  target: AdminAuditTarget,
  metadata: Record<string, any> = {},
): Promise<void> => {
  // The durable record first; the log stream below is a copy.
  try {
    await writeAuditLog(adminAuditEntry(req, action, target, metadata));
  } catch (error) {
    // This is the path where a rejecting write would reach a controller that has
    // already committed the change, so the guard belongs here and not only on the
    // seller path. The action happened; a 500 would tell the admin it did not and
    // invite a repeat.
    reportAuditFailure("Failed to write audit log", action, error);
  }
  await sendAdminAuditCopy(req, action, target, metadata);
};
