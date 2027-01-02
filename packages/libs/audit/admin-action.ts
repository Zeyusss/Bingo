import { safeAuditMetadata } from "./audit-log";

/**
 * The vocabulary of admin actions, and the row one leaves.
 *
 * It lives here rather than beside the admin service's wrapper because two services take admin
 * decisions: the admin service blocks a seller, and the ORDER service approves, refuses and pays a
 * withdrawal. The money decisions are the ones that most need a name on them, and they are taken in
 * the service that could not import the admin service's helper - so the vocabulary and the entry
 * shape are shared, and each service keeps its own wrapper for the request shape it has (an admin
 * service route carries the admin on `req.user`, the order service's admin routes carry it on
 * `req.admin`). One list, one entry shape, one collection.
 */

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
  // The money decisions: approve, refuse, and record that the rail paid. They are taken in the
  // order service, which is why this vocabulary is shared rather than living beside one service's
  // wrapper. Each names the request it was about, so the activity page can answer "who moved this
  // shop's money" without reading the request's own row.
  | "withdrawal.approve"
  | "withdrawal.refuse"
  | "withdrawal.pay"
  // The rail did not pay. It is a money decision an admin takes - it moves the request's state and
  // tells the seller - and a trail that recorded approve, refuse and pay but not this one would have
  // its hole exactly where the money went wrong.
  | "withdrawal.fail"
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
  type:
    | "user"
    | "seller"
    | "admin"
    | "verification"
    | "review"
    | "chat"
    | "settings"
    | "shipping_zone"
    | "shipping_pair"
    // A seller's withdrawal request, decided in the order service. The activity page reads this
    // type to answer "which money decisions did this admin take".
    | "withdrawal_request";
  id: string;
  label?: string | null;
};

/** The actor behind an admin action, in whichever shape the calling service holds it. */
export type AdminAuditActor = { id?: string | null; requestId?: string | null };

/**
 * The durable row an admin action leaves, as the value `writeAuditLog` takes.
 *
 * Split out from the write for the one action whose record has to commit WITH the change it
 * describes: a setting that moves money cannot be written in one transaction and recorded in another,
 * because a failed insert would leave the door moved and the trail silent. That caller writes this
 * entry inside its own `prisma.$transaction` with `throwOnFailure`, so a failure aborts the change;
 * every other caller keeps the best-effort write its service already has.
 *
 * The row keeps ids and fixed words only: no emails, notes or other free text.
 */
export const adminAuditEntry = (
  actor: AdminAuditActor,
  action: AdminAuditAction,
  target: AdminAuditTarget,
  metadata: Record<string, any> = {},
) => ({
  actorType: "admin" as const,
  actorId: actor?.id ?? null,
  action,
  targetType: target.type,
  targetId: target.id,
  metadata: safeAuditMetadata(metadata),
  requestId: actor?.requestId,
});
