import { sendLog } from "@packages/libs/logs/send-logs";
import { reportAuditFailure, safeAuditMetadata, writeAuditLog } from "@packages/libs/audit/audit-log";

// Every admin action that changes someone else's account or content leaves an
// entry here. Until now nothing did: a blocked seller, a deleted user or a
// revoked verification left no trace of who did it.
export type AdminAuditAction =
  | "user.block"
  | "user.unblock"
  | "user.delete"
  | "user.restore"
  | "user.update"
  | "user.promote_seller"
  | "seller.block"
  | "seller.unblock"
  | "seller.update"
  | "seller.delete"
  | "seller.restore"
  | "seller.demote_user"
  | "seller.promote_admin"
  | "admin.role_change"
  | "verification.approve"
  | "verification.reject"
  | "verification.require_resubmission"
  // A repair of a verificationStatus this build cannot read: the row is unopenable until the
  // value is corrected, so the record of what it was and what it became is the whole point.
  | "verification.repair_unreadable"
  | "review.hide"
  | "review.delete"
  | "chat.view"
  | "settings.platform_fee_rate"
  // A withdrawal minimum of zero is a decision, so the row records who made it and the figure
  // before it - the same audit the commission rate carries, for the same reason.
  | "settings.withdrawal_minimum";

export const auditAdminAction = async (
  req: any,
  action: AdminAuditAction,
  target: {
    type: "user" | "seller" | "admin" | "verification" | "review" | "chat" | "settings";
    id: string;
    label?: string | null;
  },
  metadata: Record<string, any> = {},
): Promise<void> => {
  const adminId = req?.user?.id ?? null;
  // The durable record first; the log stream below is a copy. The durable row
  // keeps ids and fixed words only: no emails, notes or other free text.
  try {
    await writeAuditLog({
      actorType: "admin",
      actorId: adminId,
      action,
      targetType: target.type,
      targetId: target.id,
      metadata: safeAuditMetadata(metadata),
      requestId: req?.requestId,
    });
  } catch (error) {
    // This is the path where a rejecting write would reach a controller that has
    // already committed the change, so the guard belongs here and not only on the
    // seller path. The action happened; a 500 would tell the admin it did not and
    // invite a repeat.
    reportAuditFailure("Failed to write audit log", action, error);
  }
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
    // The action already happened. A logging outage must not turn a successful
    // block or deletion into a 500 the admin retries - and the reporter cannot
    // throw, so a dead stderr does not become that 500 either. The label says
    // which of the two failed: the row above is written, only the copy is lost.
    reportAuditFailure("Failed to send the audit log copy", action, error);
  }
};
