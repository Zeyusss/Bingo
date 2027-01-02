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
  | "settings.withdrawal_minimum"
  // Whether sellers can ask for their money at all. It used to be an environment variable, which left
  // no record of who closed the door; the row is the answer to "who did this and when".
  | "settings.withdrawals_open"
  // How long a new payout destination waits before it can be paid. It landed as a column with a
  // default and no door, so the row is both the first record of anyone changing it and the answer
  // to "who shortened the hold" - the question that matters when a takeover pays out early.
  | "settings.payout_destination_hold"
  // The four numbers the trust ladder is decided on. The waits are constants; these decide who earns
  // the fast one, so the row records which of them moved and both sets of values.
  | "settings.trust_ladder"
  // One seller's own release hold. It is a wait rather than a switch, and it still needs a name on it:
  // it changes when that shop's money can leave.
  | "seller.release_delay"
  // One payout destination's hold, cleared by a person. A date write on one row, audited with the
  // date it replaced - the only way a legitimate seller who changed their wallet gets unblocked
  // before the hold runs out, and the row is what keeps it attributable.
  | "seller.payout_destination_release"
  // Delivery pricing. Each of these changes what a buyer is charged or what they are promised, and
  // the price one is the door a refused checkout points at - so the row is how a person can see who
  // set the figure that was in force when an order was refused or placed.
  | "settings.shipping_zone_price"
  | "settings.shipping_zones_seeded"
  // The zone list itself: a zone added, renamed or re-covered, deleted, or moved in the order that
  // decides which one prices an address. Each changes what a buyer is charged for delivery, so each
  // carries the before and after rather than only the new row.
  | "settings.shipping_zone_created"
  | "settings.shipping_zone_updated"
  | "settings.shipping_zone_deleted"
  | "settings.shipping_zone_moved"
  // An admin's own delivery time for one directed pair, and its removal. Both change a promise the
  // buyer is given, which is why the row carries the days before and after.
  | "settings.shipping_pair_override"
  | "settings.shipping_pair_override_removed";

export type AdminAuditTarget = {
  type: "user" | "seller" | "admin" | "verification" | "review" | "chat" | "settings" | "shipping_zone" | "shipping_pair";
  id: string;
  label?: string | null;
};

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
) => ({
  actorType: "admin" as const,
  actorId: req?.user?.id ?? null,
  action,
  targetType: target.type,
  targetId: target.id,
  metadata: safeAuditMetadata(metadata),
  requestId: req?.requestId,
});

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
