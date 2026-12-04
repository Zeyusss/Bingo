import { sendLog } from "@packages/libs/logs/send-logs";
import { safeAuditMetadata, writeAuditLog } from "@packages/libs/audit/audit-log";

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
  | "review.hide"
  | "review.delete"
  | "chat.view";

export const auditAdminAction = async (
  req: any,
  action: AdminAuditAction,
  target: {
    type: "user" | "seller" | "admin" | "verification" | "review" | "chat";
    id: string;
    label?: string | null;
  },
  metadata: Record<string, any> = {},
): Promise<void> => {
  const adminId = req?.admin?.id ?? req?.user?.id ?? null;
  // The durable record first; the log stream below is a copy. The durable row
  // keeps ids and fixed words only: no emails, notes or other free text.
  await writeAuditLog({
    actorType: "admin",
    actorId: adminId,
    action,
    targetType: target.type,
    targetId: target.id,
    metadata: safeAuditMetadata(metadata),
    requestId: req?.requestId,
  });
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
    // block or deletion into a 500 the admin retries.
    console.error(`Failed to write admin audit entry (${action}):`, error);
  }
};
