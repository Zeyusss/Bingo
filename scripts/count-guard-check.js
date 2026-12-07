#!/usr/bin/env node
// Guarded writes whose failure nobody notices.
//
// Two rules, because Prisma's plural and singular writes fail differently:
//
//  A. updateMany / deleteMany return a count. Under a state guard a zero match
//     is a silent no-op: the write did nothing and the code carries on as if it
//     had. Row 584's second half was exactly this - a case settle wrote the
//     order where refundStatus "manual_pending", never read the count, and
//     recorded the ledger and the case status anyway.
//
//  B. update / delete return the row, or throw P2025 when nothing matches,
//     which aborts the transaction. The count is not the guard and there is
//     nothing to read. The silent version of that shape is a P2025 caught and
//     swallowed, so rule B looks for a singular write under a state guard
//     inside a try whose catch does not rethrow. `return next(error)` in an
//     Express handler propagates the error exactly as `throw` does, and it is
//     the form most of this repo's controllers use; a catch that only logs, or
//     answers with a status of its own, is the swallowed one.
//
// Advisory by default: prints what it finds and exits 0. `--strict` exits 1
// when an unlisted finding is present. A broken allow-list - an entry that
// matches nothing, or one that matches more than one write - exits 1 either
// way, because that is a configuration error rather than a finding.
//
//
// ---------------------------------------------------------------------------
// Known limits of rule B, written down so nobody assumes it is wider
//
//   - A flag that is copied into another name is not followed. In
//     `if (!ok) { problem = true; }` the rule sees a branch that assigns
//     something other than the flag it read, which it counts as a record, so a
//     chain of flags is not reported. One flag is followed, not a chain.
//   - A property flag is not matched by the reset pattern, which keys on the
//     base name: `if (!state.ok) { state.ok = true; }` resets the very flag the
//     condition read, and the rule does not see it because `state.ok` is read
//     as `state`. The site is reported or not on its other statements alone.
//
// Both are false negatives, which is the direction a gate should fail in: they
// let a swallow through rather than flagging a handler that answered.
//
// Run from the repo root: node scripts/count-guard-check.js [--strict] [--json]
//
// ---------------------------------------------------------------------------
// What counts as a state guard
//
// Not a list of field names. A where clause has two kinds of condition:
//
//   selectors - which rows this is about: the id, a foreign key, a unique key
//               (sessionId, variantKey, couponCode, email, slug). A miss on a
//               selector means the row is gone.
//   guards    - what state those rows must be in: a status, a version, a
//               compare-and-swap value, a timestamp bound, a counter, a lease,
//               a flag. A miss on a guard means the row is there in another
//               state, and the write silently did nothing.
//
// So the where side is read structurally: anything that is not a selector is a
// guard. That is what makes version, lockedAt, password (a compare-and-swap
// hash), stock: { gte: 1 } and deleteMany({ where: { expiresAt: { lt } } })
// visible without naming any of them. Comparisons on a selector - id: { in:
// ids }, productId: { in: purged } - stay selectors: they still only say which
// rows.
//
// The data side has no structure to read, so it is the one place a name is
// used: a write is a state write when its data sets a field named like state
// (status, refund, attempt, version, lock, lease, flag, stock, balance, count,
// an *At stamp) or holds a value that can only be state (a Date, null, a
// boolean, a number, an increment/decrement). A write that changes no state -
// updateMany({ where: { id }, data: { name } }) - is out of scope: a miss
// there leaves a field unchanged rather than a transition unrecorded.
//
// ---------------------------------------------------------------------------
// Scope
//
// Every service's source: apps/*/src and packages. Repo-wide on purpose. The
// first cut scanned only order-service, payment-service and packages/libs, and
// that scope hid both of rule B's real sites and the one write outside it with
// a state consequence (blog-service/controllers/blog.ts, where a deleted
// comment's reports stay PENDING). A gate that cannot see a service is a gate
// with a hole in it; if the rule is worth enforcing it is worth enforcing
// everywhere, and the entries below carry the reasons for the exceptions.
//
// Unconditional writes - no where, or an empty one - are out of scope by
// definition: there is no guard to miss. So is raw SQL ($queryRaw and friends),
// which has no count to read.
//
// ---------------------------------------------------------------------------
// The allow-list
//
// An entry is a deliberate discard of the count, with the reason a reviewer
// needs to tell it from an oversight. Each one is keyed on the file, the
// enclosing function and the exact normalised statement - not on a fragment of
// the where clause. A fragment can be copied: append the same `where` to a new
// call and it inherited the permission, which the review measured. A statement
// plus its function cannot be inherited by a new call at a different site, and
// if the write itself changes the entry stops matching and the check says so
// rather than quietly covering the new shape.
//
// An entry that matches no finding is a dead entry: it reassures a reader about
// a write that is gone, or was never there. An entry that matches two findings
// is ambiguous: one of them is being covered without being read. Both fail the
// run.
//
// ---------------------------------------------------------------------------
// Known limits, so they are not silent
//
//  - A client that arrives under a name this file does not know (a parameter
//    called `store`, a `const { prisma: p } = deps`) is not followed. `tx` is
//    followed because the transaction callback names it that, and `db` because
//    this repo assigns it from deps.prisma.
//  - A where built into a variable first (`const where = {...}; tx.orders
//    .updateMany({ where })`) is reported as unreadable rather than guessed at,
//    and an unreadable where counts as an unlisted finding.
//  - A count handed to a helper (`if (claimedReminder(stamped))`) counts as read:
//    the result leaves the function and this reader does not follow it. So does
//    `const { count } = await ...`. A write inside a one-line helper whose
//    callers read the result (`const bump = () => prisma.x.updateMany(...)`) is
//    still reported, because the read happens at a call site this reader does
//    not join.
//  - A state write whose field name and value both look like plain data (a
//    string on a field called `note`) is invisible on the data side. The where
//    side does not depend on names.
//  - A client reached through a method alias declared and used on the same line
//    is not followed; one alias per line is.
//  - A write wrapped in a helper that swallows inside the helper is reported
//    only where the helper is, not at its callers: this reader does not join a
//    helper to the places it is called from.
//  - `.d.ts` files and test fixtures are not scanned.
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { stripComments } = require("./lib/strip-comments");

// Every service's source, plus the shared packages. See "Scope" above.
function defaultRoots() {
  const roots = [];
  if (fs.existsSync("apps")) {
    for (const entry of fs.readdirSync("apps", { withFileTypes: true })) {
      if (entry.isDirectory() && fs.existsSync(path.join("apps", entry.name, "src"))) {
        roots.push(path.join("apps", entry.name, "src"));
      }
    }
  }
  if (fs.existsSync("packages")) roots.push("packages");
  return roots;
}

const PLURAL = new Set(["updateMany", "deleteMany"]);
const SINGULAR = new Set(["update", "delete"]);

// The names a Prisma client is called in this repo. `tx` is the transaction
// callback's parameter; `db` is what the jobs assign deps.prisma to.
const CLIENT_NAMES = new Set(["prisma", "prismadb", "tx", "db"]);

// Keys that say which rows, not what state they are in. A foreign key ends in
// Id or _id (userId, productId, file_id); these are the rest.
const SELECTOR_KEY = /^(?:id|_id|.*Id|.*_id|variantKey|couponCode|discountCode|email|phone|slug|sku)$/;

// The data side's one name-based notion. See "What counts as a state guard".
const STATE_NAME =
  /(?:status|state|stage|refund|attempt|version|lock|lease|flag|frozen|owed|reserved|stock|balance|count|minor|total|amount|price|paid|pending|deleted|default|expires|confirmed|cancelled|canceled|settled|reopened|answered|escalated|decided|sent|seen|hidden|read|unread|active|verified|disabled|enabled)/i;

// Deliberate discards. See "The allow-list" above for what an entry may say.
const ALLOW = [
  {
    rule: "A",
    file: "apps/admin-service/src/controllers/admin/notifications.ts",
    fn: "markAllNotificationsAsRead",
    stmt:
      "prisma.notifications.updateMany({ where: { receiverId: { in: adminUsers.map((admin) => admin.id) }, status: \"Unread\", }, data: { status: \"Read\" }, })",
    reason:
      "Marks every admin's unread notifications read. Zero matches means there were none; the response says the same either way.",
  },
  {
    rule: "A",
    file: "apps/admin-service/src/controllers/admin/notifications.ts",
    fn: "markAllUserNotificationsAsRead",
    stmt:
      "prisma.notifications.updateMany({ where: { receiverId: req.user.id, status: \"Unread\", }, data: { status: \"Read\", }, })",
    reason:
      "Marks this admin's unread notifications read. A miss means there were none.",
  },
  {
    rule: "A",
    file: "apps/admin-service/src/controllers/admin/notifications.ts",
    fn: "deleteAllReadUserNotifications",
    stmt:
      "prisma.notifications.deleteMany({ where: { receiverId: req.user.id, status: \"Read\", }, })",
    reason:
      "Deletes this admin's read notifications. A miss means there were none.",
  },
  {
    rule: "A",
    file: "apps/admin-service/src/controllers/admin/notifications.ts",
    fn: "deleteAllReadAdminNotifications",
    stmt:
      "prisma.notifications.deleteMany({ where: { receiverId: { in: adminIds }, status: \"Read\", }, })",
    reason:
      "Deletes the read notifications of every admin. A miss means there were none.",
  },
  {
    rule: "A",
    file: "apps/admin-service/src/controllers/admin/reviews.ts",
    fn: "resolveReports",
    stmt:
      "prisma.reviewReports.updateMany({ where: { reviewId, reviewType, AND: [unset(\"resolvedAt\")] }, data: { resolvedAt: new Date(), resolvedAction: action }, })",
    reason:
      "Resolves the open reports on a review, guarded on resolvedAt unset. A miss means they are already resolved, which is the end state this wants.",
  },
  {
    rule: "A",
    file: "apps/auth-service/src/controllers/auth/addresses.ts",
    fn: "addUserAddress",
    stmt:
      "tx.address.updateMany({ where: { userId, }, data: { isDefault: false, }, })",
    reason:
      "Clears the account's previous default before the new address is created in the same transaction. A miss means no other address was the default.",
  },
  {
    rule: "A",
    file: "apps/auth-service/src/controllers/auth/addresses.ts",
    fn: "editUserAddress",
    stmt:
      "tx.address.updateMany({ where: { userId }, data: { isDefault: false }, })",
    reason:
      "Clears the previous default before the edited address is written in the same transaction. A miss means no other address was the default.",
  },
  {
    rule: "A",
    file: "apps/auth-service/src/controllers/auth/addresses.ts",
    fn: "setDefaultUserAddress",
    stmt:
      "prisma.address.updateMany({ where: { userId }, data: { isDefault: false }, })",
    reason:
      "Clears the previous default before the new one is written in the same transaction. A miss means no other address was the default.",
  },
  {
    rule: "A",
    file: "apps/auth-service/src/controllers/auth/admin.ts",
    fn: "loginAdmin",
    stmt:
      "prisma.users.updateMany({ where: { id: user.id, password: storedHash }, data: { password: hashed }, })",
    reason:
      "Rewrites a password hash on login, conditional on the row still holding the hash this login verified. A miss means the password changed in between, and writing the old hash back would undo it.",
  },
  {
    rule: "A",
    file: "apps/auth-service/src/controllers/auth/seller.ts",
    fn: "loginSeller",
    stmt:
      "prisma.sellers.updateMany({ where: { id: seller.id, password: storedHash }, data: { password: hashed }, })",
    reason:
      "Rewrites a password hash on login, conditional on the row still holding the hash this login verified. A miss means the password changed in between.",
  },
  {
    rule: "A",
    file: "apps/auth-service/src/controllers/auth/user-auth.ts",
    fn: "userLogin",
    stmt:
      "prisma.users.updateMany({ where: { id: user.id, password: storedHash }, data: { password: hashed }, })",
    reason:
      "Rewrites a password hash on login, conditional on the row still holding the hash this login verified. A miss means the password changed in between.",
  },
  {
    rule: "A",
    file: "apps/auth-service/src/utils/logout-sessions.ts",
    fn: "bumpTokenVersionFromCookies",
    stmt:
      "prisma.sellers.updateMany({ where: { id: payload.id, ...guard }, data })",
    reason:
      "Bumps the token version only if it still holds the version this request read. A miss means the session was already ended or the password changed, and the session it was asked to end is dead either way.",
  },
  {
    rule: "A",
    file: "apps/auth-service/src/utils/logout-sessions.ts",
    fn: "bumpTokenVersionFromCookies",
    stmt:
      "prisma.users.updateMany({ where: { id: payload.id, ...guard }, data })",
    reason:
      "Bumps the token version only if it still holds the version this request read. A miss means the session was already ended or the password changed.",
  },
  {
    rule: "A",
    file: "apps/blog-service/src/controllers/blog.ts",
    fn: "deleteBlogImage",
    stmt:
      "prisma.images.deleteMany({ where: { file_id: fileId, OR: [{ shopId }, { products: { shopId } }], }, })",
    reason:
      "Deletes this shop's records for a file already deleted at ImageKit. A miss means the row is already gone.",
  },
  {
    rule: "A",
    file: "apps/chatting-service/src/websocket.ts",
    fn: "createWebSocketServer",
    stmt:
      "prisma.participant.updateMany({ where: { sellerId: person.id }, data: { lastSeenAt: new Date() }, })",
    reason:
      "Presence stamp on the seller's participant rows. A miss means there are none.",
  },
  {
    rule: "A",
    file: "apps/chatting-service/src/websocket.ts",
    fn: "createWebSocketServer",
    stmt:
      "prisma.participant.updateMany({ where: { userId: person.id }, data: { lastSeenAt: new Date() }, })",
    reason:
      "Presence stamp on the user's participant rows. A miss means there are none.",
  },
  {
    rule: "A",
    file: "apps/chatting-service/src/websocket.ts",
    fn: "createWebSocketServer",
    stmt:
      "prisma.participant.updateMany({ where: { sellerId: rawUserId }, data: { lastSeenAt: new Date() }, })",
    reason:
      "Presence stamp when the seller goes offline. A miss means there are no participant rows for them.",
  },
  {
    rule: "A",
    file: "apps/chatting-service/src/websocket.ts",
    fn: "createWebSocketServer",
    stmt:
      "prisma.participant.updateMany({ where: { userId: rawUserId }, data: { lastSeenAt: new Date() }, })",
    reason:
      "Presence stamp when the user goes offline. A miss means there are no participant rows for them.",
  },
  {
    rule: "A",
    file: "apps/kafka-service/src/services/analytics.service.ts",
    fn: "updateProductAnalytics",
    stmt:
      "prisma.productAnalytics.updateMany({ where: { productId: event.productId, cartAdds: { gt: 0 } }, data: { cartAdds: { decrement: 1 }, lastViewedAt: new Date() }, })",
    reason:
      "Takes one off the cart-add counter, guarded on it being above zero. A miss means it is already zero, and it must not go negative.",
  },
  {
    rule: "A",
    file: "apps/kafka-service/src/services/analytics.service.ts",
    fn: "updateProductAnalytics",
    stmt:
      "prisma.productAnalytics.updateMany({ where: { productId: event.productId, wishListAdds: { gt: 0 } }, data: { wishListAdds: { decrement: 1 }, lastViewedAt: new Date() }, })",
    reason:
      "Takes one off the wishlist counter, guarded on it being above zero. A miss means it is already zero, and it must not go negative.",
  },
  {
    rule: "A",
    file: "apps/order-service/src/controllers/order/orders.ts",
    fn: "createOrder",
    stmt:
      "prisma.orders.updateMany({ where: { id: order.id, status: \"abandoned\", AND: [unset(\"needsReconciliationAt\")], }, data: { status: \"Cancelled\", ...refundRecord(refunded, order.total), paymentIntentId: paymentIntent.id, }, })",
    reason:
      "Deliberate: a stamped order belongs to the person reconciling it, not to this handler, and the comment says so. The refund did happen; the order's books are the person's to close.",
  },
  {
    rule: "A",
    file: "apps/order-service/src/controllers/order/payment.ts",
    fn: "slideCheckoutWindow",
    stmt:
      "prisma.orders.updateMany({ where: { sessionId, status: \"pending_payment\" }, data: { checkoutExpiresAt: new Date(Date.now() + remainingMs) }, })",
    reason:
      "Extends the checkout window. A miss leaves the old window, which is the safe direction.",
  },
  {
    rule: "A",
    file: "apps/order-service/src/controllers/order/payment.ts",
    fn: "recordPlatformFee",
    stmt:
      "prisma.orders.updateMany({ where: { id: share.id, status: \"pending_payment\" }, data: { platformFeeMinor: share.feeMinor }, })",
    reason:
      "Writes the per-order fee share. A miss means the order completed or vanished between the read and the write, and the fee is still on the intent that carries it; the failure is logged with the order ids.",
  },
  {
    rule: "A",
    file: "apps/order-service/src/controllers/order/payment.ts",
    fn: "createPaymentIntent",
    stmt:
      "prisma.orders.updateMany({ where: { sessionId, status: \"pending_payment\", AND: [unset(\"paymentIntentId\")] }, data: { paymentIntentId: paymentIntent.id }, })",
    reason:
      "Attaches the intent once. A miss means the orders already carry one or are no longer pending, both correct.",
  },
  {
    rule: "A",
    file: "apps/order-service/src/controllers/order/payment.ts",
    fn: "createPaymentSession",
    stmt:
      "prisma.orders.updateMany({ where: { sessionId, status: \"pending_payment\", AND: [unset(\"needsReconciliationAt\")], }, data: { recoveryEmailSentAt: new Date(), updatedAt: new Date() }, })",
    reason:
      "Stamps the recovery email. A miss means it was already sent or the order moved; nothing money-bearing follows.",
  },
  {
    rule: "A",
    file: "apps/order-service/src/jobs/case-sweep.job.ts",
    fn: "retryHelpRequestNotifications",
    stmt:
      "prisma.help_requests.updateMany({ where: { id: request.id, sellerNotifyLeaseUntil: lease }, data: { sellerNotifyLeaseUntil: null }, })",
    reason:
      "Hands the claim back, conditioned on the lease this run set. A miss means another sweep took the lease in the meantime, and clearing that run's lease is exactly what must not happen.",
  },
  {
    rule: "A",
    file: "apps/order-service/src/jobs/order-lifecycle.job.ts",
    fn: "queueLostWebhookRefund",
    stmt:
      "db.orders.updateMany({ where: { id: order.id, status: 'abandoned', AND: [unset('paidIntentSeenAt'), notAwaitingReconciliation()], }, data: { paidIntentSeenAt: new Date() }, })",
    reason:
      "Stamps the first sighting of a charge. The function returns false either way, so a miss delays the cancel rather than allowing one.",
  },
  {
    rule: "A",
    file: "apps/order-service/src/jobs/order-lifecycle.job.ts",
    fn: "markSweepAttempt",
    stmt:
      "prisma.orders.updateMany({ where: { id: orderId }, data: { sweepAttemptedAt: new Date() }, })",
    reason:
      "The write already sits in its own try/catch that logs a warning, so a thrown stamp cannot abort the sweep; this entry covers the other case, a write that matches zero rows and throws nothing. A zero match here needs the row to be gone between the read that produced orderId and this stamp, and a row that is gone has already left the sweep's own query, so the cost is bounded by that race rather than repeating on every run: the next run does not see the order at all. Nothing records the miss and nothing needs to, because there is no work left to repeat. Delete the entry if the sweep ever stops being a skip.",
  },
  {
    rule: "A",
    file: "apps/order-service/src/jobs/order-lifecycle.job.ts",
    fn: "sweepAbandonedOrders",
    stmt:
      "prisma.orders.updateMany({ where: { id: stale.id, status: 'abandoned', AND: [notAwaitingReconciliation()] }, data: { paymentIntentId: null }, })",
    reason:
      "Clears an intent on a stale abandoned order so the same charge cannot be attached twice. A miss leaves the intent, which is the safe direction.",
  },
  {
    rule: "A",
    file: "apps/order-service/src/jobs/order-lifecycle.job.ts",
    fn: "settlePendingRefund",
    stmt:
      "db.orders .updateMany({ where: { id: order.id, refundStatus: 'pending' }, data: { refundNote: `The last refund attempt failed: ${String((error as any)?.message ?? error)}` }, })",
    reason:
      "Records the provider's answer on the order after a failed refund attempt. A miss means another writer moved the order off pending; the attempt was already counted and the note is a convenience for whoever reads the order next.",
  },
  {
    rule: "A",
    file: "apps/product-service/src/controllers/product/images.ts",
    fn: "deleteProductImage",
    stmt:
      "prisma.images.deleteMany({ where: { file_id: fileId, OR: [{ shopId }, { products: { shopId } }], }, })",
    reason:
      "Deletes this shop's records for a file already deleted at ImageKit. A miss means the row is already gone.",
  },
  {
    rule: "A",
    file: "apps/product-service/src/jobs/product-cron.job.ts",
    fn: "purgeDoomedProducts",
    stmt:
      "tx.stock_reservations.deleteMany({ where: { productId: { in: purged }, state: { in: [\"released\", \"committed\"] }, }, })",
    reason:
      "Removes terminal reservation rows for products this run just hard-deleted. A miss means there are none, or the product came back and its rows are kept.",
  },
  {
    rule: "A",
    file: "apps/product-service/src/services/abandoned-cart.service.ts",
    fn: "removeAbandonedCartRecord",
    stmt:
      "prisma.abandoned_carts.deleteMany({ where: { userId, emailOptOut: false }, })",
    reason:
      "Deletes the reminder record of a buyer who has not opted out. A miss means there is no record to delete.",
  },
  {
    rule: "A",
    file: "apps/product-service/src/services/abandoned-cart.service.ts",
    fn: "removeAbandonedCartRecord",
    stmt:
      "prisma.abandoned_carts.updateMany({ where: { userId, emailOptOut: true }, data: { emailSentAt: null, emailCount: 0 }, })",
    reason:
      "Resets the reminder history on the opt-out row, which is kept. A miss means there is no opt-out row.",
  },
  {
    rule: "A",
    file: "apps/product-service/src/services/abandoned-cart.service.ts",
    fn: "releaseAbandonedCartClaim",
    stmt:
      "prisma.abandoned_carts.updateMany({ where: { userId, emailLeaseUntil: lease }, data: { emailLeaseUntil: null }, })",
    reason:
      "Releases the email lease only if it still holds the lease this run took. A miss means another run owns it now, and clearing that run's lease is what this must not do.",
  },
  {
    rule: "A",
    file: "apps/seller-service/src/controllers/seller/notifications.ts",
    fn: "markAllSellerNotificationsAsRead",
    stmt:
      "prisma.notifications.updateMany({ where: { receiverId: sellerId, status: \"Unread\", }, data: { status: \"Read\" }, })",
    reason:
      "Marks this seller's unread notifications read. A miss means there were none.",
  },
  {
    rule: "A",
    file: "apps/admin-service/src/controllers/admin/seller-retirement.ts",
    fn: "retireSeller",
    stmt:
      "tx.products.updateMany({ where: withProductNotDeleted({ shopId: seller.shop.id, }), data: { isDeleted: true, deletedAt: opts.purgeProducts ? when : null, }, })",
    reason:
      "Retiring a seller hides the shop's live products. The where comes from withProductNotDeleted(), which adds deletedAt: null, so a miss means every product is already hidden and there is nothing left to hide.",
  },
  {
    rule: "A",
    file: "apps/admin-service/src/controllers/admin/sellers.ts",
    fn: "restoreSeller",
    stmt:
      "prisma.products.updateMany({ where: { shopId: seller.shop.id, isDeleted: true, OR: hiddenByRetirement, }, data: { isDeleted: false, deletedAt: null }, })",
    reason:
      "Un-hides a seller's hidden products. The where selects isDeleted: true, so a miss means nothing is hidden and there is nothing to restore.",
  },
  {
    rule: "A",
    file: "apps/order-service/src/controllers/order/cases.ts",
    fn: "clearUnattributedRefund",
    stmt:
      "tx.orders.updateMany({ where: { id: order.id }, data: { refundUnattributedAt: null, updatedAt: now }, })",
    reason:
      "Clears the unattributed mark on the order whose amount was just recorded, in the same transaction and on the row it read. A miss would need the order row to vanish inside its own transaction, which nothing does.",
  },
  {
    rule: "A",
    file: "apps/order-service/src/controllers/order/orders.ts",
    fn: "claimAndRestock#1",
    stmt:
      "tx.products.updateMany({ where: { id: item.productId }, data: { stock: { increment: item.quantity } }, })",
    reason:
      "Gives back the stock of a hard-deleted product. updateMany rather than update is deliberate: a row that is gone has no stock to restore, and a miss must not throw.",
  },
  {
    rule: "A",
    file: "apps/order-service/src/controllers/order/orders.ts",
    fn: "claimAndRestock#1",
    stmt:
      "tx.discount_codes.updateMany({ where: { discountCode: order.couponCode, usedCount: { gt: 0 } }, data: { usedCount: { decrement: removed.count } }, })",
    reason:
      "Gives the coupon use back, guarded on usedCount > 0: a miss means the count is already zero and decrementing it would be wrong.",
  },
  {
    rule: "A",
    file: "apps/order-service/src/controllers/order/orders.ts",
    fn: "claimAndRestock#2",
    stmt:
      "tx.products.updateMany({ where: { id: item.productId }, data: { stock: { increment: item.quantity } }, })",
    reason:
      "The same pair as the first claimAndRestock closure, in the second one. Gives back the stock of a hard-deleted product. updateMany rather than update is deliberate: a row that is gone has no stock to restore, and a miss must not throw.",
  },
  {
    rule: "A",
    file: "apps/order-service/src/controllers/order/orders.ts",
    fn: "claimAndRestock#2",
    stmt:
      "tx.discount_codes.updateMany({ where: { discountCode: order.couponCode, usedCount: { gt: 0 } }, data: { usedCount: { decrement: removed.count } }, })",
    reason:
      "The same pair as the first claimAndRestock closure, in the second one. Gives the coupon use back, guarded on usedCount > 0: a miss means the count is already zero and decrementing it would be wrong.",
  },
  {
    rule: "A",
    file: "apps/order-service/src/controllers/order/shared.ts",
    fn: "completeOrders",
    stmt:
      "tx.orders.updateMany({ where: { id: { in: done.map((order: any) => order.id) } }, data: { notifyPendingAt: new Date() }, })",
    reason:
      "Stamps notifyPendingAt on the orders this call just moved to done, by id. A miss means the row is gone, and nothing reads the stamp of a row that is not there.",
  },
  {
    rule: "A",
    file: "apps/order-service/src/utils/coupon-claim.ts",
    fn: "giveBackCouponUse",
    stmt:
      "prisma.coupon_user_usage.updateMany({ where: { couponId, userId, count: { gt: 0 } }, data: { count: { decrement: 1 } }, })",
    reason:
      "Guarded decrement on count > 0. A miss means the usage row is absent or already zero, so there is nothing to give back.",
  },
  {
    rule: "A",
    file: "apps/order-service/src/utils/coupon-claim.ts",
    fn: "retakeCouponUse",
    stmt:
      "prisma.coupon_user_usage.updateMany({ where: { couponId, userId }, data: { count: { increment: 1 } }, })",
    reason:
      "An increment with no guard, by design: the row is created by the claim, and a miss means there is no usage row to increment. Taking a use back never invents a row.",
  },
  {
    rule: "A",
    file: "apps/product-service/src/controllers/cart.ts",
    fn: "addToCart",
    stmt:
      "prisma.cart_items.updateMany({ where: { userId, productId, variantKey, quantity: { lte: room - quantity } }, data: { quantity: { increment: quantity } } })",
    reason:
      "This entry covers the write and nothing else. bumpExistingLine is a one-line helper, and the load-bearing part is at its call sites, which this check does not read: the caller compares the count and turns a miss into a 400, and if that comparison is ever removed the buyer is told the item was added when it was not. The entry cannot verify that. Delete it if the reader learns to follow a promise into a variable, or replace it with a check that reads the call site.",
  },
  {
    rule: "A",
    file: "apps/product-service/src/controllers/cart.ts",
    fn: "removeFromCart",
    stmt:
      "prisma.cart_items.deleteMany({ where: { userId, productId, ...(variantKey === undefined ? {} : { variantKey }) } })",
    reason:
      "Deletes the cart line, with the where built by a conditional spread this reader cannot parse. A miss means the line is already gone, and a delete that matches nothing has the same outcome.",
  },
  {
    rule: "A",
    file: "apps/product-service/src/utils/discount-code-claim.ts",
    fn: "releaseDiscountCodeClaim",
    stmt:
      "prisma.discountCodeClaims.deleteMany({ where: { sellerId, lockedAt } })",
    reason:
      "Release-if-still-ours. A miss means another request has taken the claim, and doing nothing is the correct release.",
  },
  {
    rule: "A",
    file: "apps/seller-service/src/controllers/seller/shop.ts",
    fn: "deleteShop",
    stmt:
      "prisma.products.updateMany({ where: withProductNotDeleted({ shopId: seller.shop.id, }), data: { isDeleted: true, deletedAt }, })",
    reason:
      "Hides the shop's live products through withProductNotDeleted(). A miss means every product is already hidden.",
  },
  {
    rule: "A",
    file: "apps/seller-service/src/controllers/seller/shop.ts",
    fn: "restoreShop",
    stmt:
      "prisma.products.updateMany({ where: { shopId: seller.shop.id, isDeleted: true, OR: [{ deletedAt }, { deletedAt: null }, { deletedAt: { isSet: false } }], }, data: { isDeleted: false, deletedAt: null }, })",
    reason:
      "Un-hides the shop's hidden products, selected on isDeleted: true. A miss means nothing is hidden.",
  },
  {
    rule: "A",
    file: "apps/seller-service/src/jobs/shop-deletion.job.ts",
    fn: "runShopDeletion",
    stmt:
      "tx.products.updateMany({ where: withProductNotDeleted({ shopId: shop.id, }), data: { isDeleted: true, deletedAt: now }, })",
    reason:
      "Inside the per-shop transaction, hides the shop's live products through withProductNotDeleted(). A miss means no live products remain.",
  },
];

// ---------------------------------------------------------------------------
// Text helpers. Every one of them preserves length and line numbers: the code
// is blanked, never cut, so an offset found in the masked copy is the offset a
// reader can point at in the file.
// ---------------------------------------------------------------------------

function blankStrings(src) {
  const out = src.split("");
  let quote = null;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quote) {
      if (c === "\\") {
        out[i] = " ";
        if (i + 1 < src.length) {
          out[i + 1] = " ";
          i++;
        }
        continue;
      }
      if (c === quote) {
        quote = null;
        continue;
      }
      if (c !== "\n") out[i] = " ";
      continue;
    }
    if (c === '"' || c === "'" || c === "`") quote = c;
  }
  return out.join("");
}

function lineIndex(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text[i] === "\n") starts.push(i + 1);
  return (offset) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
}

function lineOffset(lines, index) {
  let offset = 0;
  for (let i = 0; i < index; i++) offset += lines[i].length + 1;
  return offset;
}

// The spans of each top-level entry inside the bracket at `open`. Masked text,
// so a comma in a string or a nested call cannot split an entry.
function topLevelSpans(masked, open) {
  const spans = [];
  let depth = 0;
  let start = open + 1;
  for (let i = open; i < masked.length; i++) {
    const c = masked[i];
    if (c === "{" || c === "[" || c === "(") depth++;
    else if (c === "}" || c === "]" || c === ")") {
      depth--;
      if (depth === 0) {
        spans.push([start, i]);
        return spans;
      }
    } else if (c === "," && depth === 1) {
      spans.push([start, i]);
      start = i + 1;
    }
  }
  return spans;
}

function matching(masked, open, openChar, closeChar) {
  let depth = 0;
  for (let i = open; i < masked.length; i++) {
    if (masked[i] === openChar) depth++;
    else if (masked[i] === closeChar) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

// The entries of an object literal as { key, value, valueAt }. `key` is null
// for a spread or anything else this reader cannot name; `valueAt` is the
// offset the value starts at, so the caller can read a nested object.
function objectEntries(masked, code, open) {
  const entries = [];
  for (const [start, end] of topLevelSpans(masked, open)) {
    const text = code.slice(start, end).trim();
    const view = masked.slice(start, end).trim();
    if (!text) continue;
    const trimmedAt = start + (masked.slice(start, end).length - masked.slice(start, end).trimStart().length);
    if (view.startsWith("...")) {
      entries.push({ key: null, value: text.slice(3).trim(), valueAt: -1 });
      continue;
    }
    const m = view.match(/^(["']?)([\w$]+)\1\s*:/);
    if (!m) {
      const shorthand = /^[\w$]+$/.test(view);
      entries.push({ key: shorthand ? view : null, value: text, valueAt: shorthand ? trimmedAt : -1 });
      continue;
    }
    let valueAt = trimmedAt + m[0].length;
    while (valueAt < masked.length && /\s/.test(masked[valueAt])) valueAt++;
    entries.push({ key: m[2], value: text.slice(m[0].length).trim(), valueAt });
  }
  return entries;
}

function normalise(text) {
  return text.replace(/\s+/g, " ").trim();
}

// ---------------------------------------------------------------------------
// What the write is
// ---------------------------------------------------------------------------

// A where that is only selectors cannot be in the wrong state; anything else
// can. readable is false when the where is not an object literal.
function readWhere(masked, code, open) {
  const entries = objectEntries(masked, code, open);
  if (entries.length === 0) return { readable: true, guarded: false, unconditional: true };
  for (const entry of entries) {
    if (entry.key === null) return { readable: false, guarded: true };
    if (/^(AND|OR|NOT)$/.test(entry.key)) return { readable: true, guarded: true };
    // A selector says which rows, whatever it is compared with: id: { in: ids }
    // and productId: { in: purged } are still only a list of rows.
    if (SELECTOR_KEY.test(entry.key)) continue;
    return { readable: true, guarded: true };
  }
  return { readable: true, guarded: false };
}

// `F: { isSet: false }` or `F: { notIn: [...] }`: the write is saying the field
// was never set, or is not in a set it is moving the field out of. Both are
// first-writer-wins conditions on a fact.
//
// A bare `F: null` is not one of them, and the difference is not pedantry.
// Prisma's `isSet: false` means the field was never written; `null` means it
// holds null, which something may have put there deliberately. A lock is the
// case that shows why: a lease is released by setting its field to null, so
// `where: { lockedAt: null }, data: { lockedAt: now }` is a claim, and a miss
// means somebody else holds it. The code that ignores that count carries on
// without the lock, which is the loss rule A exists to catch.
function isAbsenceCondition(value) {
  const text = normalise(value);
  if (/^\{\s*isSet\s*:\s*false\s*\}$/.test(text)) return true;
  if (/^\{\s*notIn\s*:/.test(text)) return true;
  return false;
}

// The fields a where requires to be absent or outside a set, at any depth under
// AND, OR or NOT. These are the fields a write may compare-and-set on: a zero
// match says the field already holds the value the write would have put there.
function absentGuards(masked, code, open, into = []) {
  for (const entry of objectEntries(masked, code, open)) {
    if (entry.key === null) continue;
    if (/^(AND|OR|NOT)$/.test(entry.key)) {
      const at = entry.valueAt;
      if (at < 0) continue;
      if (masked[at] === "[") {
        for (const [start] of topLevelSpans(masked, at)) {
          let inner = start;
          while (inner < masked.length && /\s/.test(masked[inner])) inner++;
          if (masked[inner] === "{") absentGuards(masked, code, inner, into);
        }
      } else if (masked[at] === "{") {
        absentGuards(masked, code, at, into);
      }
      continue;
    }
    if (SELECTOR_KEY.test(entry.key)) continue;
    if (isAbsenceCondition(entry.value)) into.push(entry.key);
  }
  return into;
}

function readData(masked, code, open) {
  const entries = objectEntries(masked, code, open);
  if (entries.length === 0) return { readable: true, state: false };
  for (const entry of entries) {
    if (entry.key === null) return { readable: false, state: true };
    if (STATE_NAME.test(entry.key)) return { readable: true, state: true };
    if (/^\{\s*(?:increment|decrement|multiply|divide)\b/.test(entry.value)) {
      return { readable: true, state: true };
    }
  }
  return { readable: true, state: false };
}

// The file-level aliases this reader can follow: other names for a client, a
// destructured model, a method pulled off a model. Collected before any call is
// read, because a call may use an alias declared above it.
function collectAliases(masked) {
  const clients = new Set(CLIENT_NAMES);
  const models = new Map();
  const methods = new Map();

  for (const line of masked.split("\n")) {
    let m = line.match(/^\s*(?:const|let|var)\s+([\w$]+)\s*=\s*([\w$]+)\s*;?\s*$/);
    if (m && clients.has(m[2])) {
      clients.add(m[1]);
      continue;
    }
    m = line.match(/^\s*(?:const|let|var)\s*\{([^}]*)\}\s*=\s*([\w$]+)\s*;?\s*$/);
    if (m && clients.has(m[2])) {
      for (const part of m[1].split(",")) {
        const pair = part.split(":").map((item) => item.trim());
        if (!pair[0]) continue;
        models.set(pair[1] || pair[0], pair[0]);
      }
      continue;
    }
    m = line.match(
      /^\s*(?:const|let|var)\s+([\w$]+)\s*=\s*([\w$]+)\s*(?:\.\s*([\w$]+)|\[\s*["']([\w$]+)["']\s*\])\s*\.\s*(updateMany|deleteMany|update|delete)\s*;?\s*$/
    );
    if (m && clients.has(m[2])) methods.set(m[1], { model: m[3] || m[4], method: m[5] });
  }
  return { clients, models, methods };
}

// The function a line sits in, and where that function's body ends. The nearest
// enclosing declaration wins, so a write inside a helper is keyed to the helper
// and not to the route that calls it.
const FUNCTION_PATTERNS = [
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([\w$]+)/,
  /^\s*(?:export\s+)?(?:const|let|var)\s+([\w$]+)\s*=\s*(?:async\s*)?(?:function\b|\()/,
  /^\s*(?:export\s+)?(?:const|let|var)\s+([\w$]+)\s*=\s*(?:async\s*)?[\w$]+\s*=>/,
  // A job is a name assigned to a scheduler call that takes the worker as its
  // last argument: const x = scheduleJob("name", "cron", trackedRun("y", async () => {.
  /^\s*(?:export\s+)?(?:const|let|var)\s+([\w$]+)\s*=\s*[\w$.]+\s*\(/,
  /^\s*([\w$]+)\s*=\s*(?:async\s*)?(?:function\b|\()/,
];

const NOT_A_NAME = /^(?:if|for|while|switch|catch|return|await|typeof|new)$/;

// A file can declare the same name twice - two closures called claimAndRestock
// in one controller - and then the name alone does not say which write this is.
// The first declaration of a repeated name is `name#1` and the second `name#2`,
// so an entry can name one of them. The ordinal is stable while the same-named
// declarations stay in order; insert another above and the entry stops matching,
// which the check reports as a dead entry rather than covering a new write.
function lineIndexOf(lines, offset) {
  let lo = 0;
  let hi = lines.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lineOffset(lines, mid) <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function qualifiedName(lines, name, atLine) {
  const count = (from, to) => {
    let seen = 0;
    for (let i = from; i <= to; i++) {
      for (const pattern of FUNCTION_PATTERNS) {
        const m = lines[i].match(pattern);
        if (m && m[1] === name) {
          seen++;
          break;
        }
      }
    }
    return seen;
  };
  const before = count(0, atLine);
  const after = count(atLine + 1, lines.length - 1);
  if (before === 1 && after === 0) return name;
  return `${name}#${before}`;
}

function enclosingFunction(masked, lines, index, offset) {
  for (let i = index; i >= 0; i--) {
    for (const pattern of FUNCTION_PATTERNS) {
      const m = lines[i].match(pattern);
      if (!m || !m[1] || NOT_A_NAME.test(m[1])) continue;
      const start = lineOffset(lines, i);
      // The body's brace, not the first brace: a destructured parameter list
      // opens one of its own, and `=> {` is the body while `({ a }) =>` is not.
      // The body has to belong to this declaration: stop at the end of its
      // statement, so an arrow with an expression body does not borrow the next
      // block's brace and answer for a write it does not contain.
      // The end of this declaration's own statement: the first `;` outside every
      // bracket, so a parameter's type literal (which uses semicolons) does not
      // cut the probe before the body.
      let limit = Math.min(masked.length, start + 1200);
      let depth = 0;
      for (let k = start; k < limit; k++) {
        const c = masked[k];
        if (c === "(" || c === "[" || c === "{") depth++;
        else if (c === ")" || c === "]" || c === "}") depth--;
        else if (c === ";" && depth <= 0) {
          limit = k;
          break;
        }
      }
      const probe = masked.slice(start, limit);
      const arrow = probe.match(/=>\s*\{/);
      const paren = probe.match(/\)\s*\{/);
      let open = -1;
      if (arrow && (!paren || arrow.index < paren.index)) open = start + arrow.index + arrow[0].length - 1;
      else if (paren) open = start + paren.index + paren[0].length - 1;
      if (open < 0) continue;
      // A declaration whose body does not contain the write is not the write's
      // function: an arrow with an expression body has no brace of its own, and
      // the next function's brace is not it.
      if (open < 0 || open > offset) continue;
      const close = matching(masked, open, "{", "}");
      if (close < 0) return { name: m[1], start, end: masked.length };
      if (offset > close) continue;
      return { name: m[1], start, end: close };
    }
  }
  return { name: "<top level>", start: 0, end: masked.length };
}

// Is the count of the call's own result read? Scoped to the variable the call
// was assigned to and to the function it sits in, so an unrelated `result.count`
// further down the file cannot answer for it; and a line that only logs the
// count does not count as reading it, because a log records the miss instead of
// acting on it.
const LOG_STATEMENT =
  /(?:^|[^\w$])(?:console|logger|log|deps\s*\.\s*logger|req\s*\.\s*logger)\s*\.\s*[\w$]+\s*\(/;

function readsCount(code, from, to, varName, destructured) {
  if (destructured) return true;
  // `(await prisma.x.updateMany(...)).count` reads the result it was not
  // assigned to, so the parentheses between the call and the property are part
  // of the same read.
  if (/^\s*\)?\s*\.\s*count\b/.test(code.slice(from, from + 64))) return true;
  if (!varName) return false;
  const window = code.slice(from, to);
  // Handed to a helper (`claimedReminder(stamped)`) is a read this file cannot
  // follow: the result leaves the function. Counted as read, and said so in the
  // known limits.
  const handed = new RegExp("[,(]\\s*" + varName + "\\s*[,)]");
  if (handed.test(window)) return true;
  const pattern = new RegExp("(?:^|[^\\w$.])" + varName + "\\s*\\??\\.\\s*count\\b", "g");
  let m;
  while ((m = pattern.exec(window))) {
    const at = m.index + m[0].length - m[0].trimStart().length;
    const before = window.slice(0, at);
    const statementStart = Math.max(before.lastIndexOf(";"), before.lastIndexOf("{"), before.lastIndexOf("}"));
    if (LOG_STATEMENT.test(window.slice(statementStart + 1, at))) continue;
    return true;
  }
  return false;
}

// The catch block that would swallow a P2025, or null when the write is not in
// a try or its catch propagates. A failure is swallowed two ways here: a catch
// clause, and a `.catch()` chained onto the call itself. Both are read.
const RETHROW = /(?:\bthrow\b|\bnext\s*\(|\bPromise\s*\.\s*reject\b)/;

// A catch that does more than log is handling the failure, not swallowing it.
// Two shapes count as handling. It can call something that is not a logger -
// the refund paths alert a person - and it can set a flag that a later
// condition acts on. A catch that only logs, or that sets a flag nobody reads,
// is still a swallow: that is the shape that made a failed write look done.
const LOG_ONLY = /^(?:[\w$]+\.)*(?:logger|log|console)(?:\.[\w$]+)*\s*\(/;
const ASSIGNMENT = /^([\w$]+(?:\.[\w$]+)*)\s*(?:\+|-|\|\||&&)?=(?![=>])/;

// A branch records the failure only if it does something that is neither a log
// call nor a write to the flag itself. Three shapes that look like handling and
// are not: a log line where the record should be (`if (!ok) logger.error(...)`),
// the flag reset inside the branch that reads it (`if (!ok) { ok = true; }` -
// un-recording the failure, and the cheapest way to turn a red finding green),
// and a bare return that hands the caller the success the write did not earn.
function branchRecords(branch, flag) {
  const statements = branch
    .trim()
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && part !== "}");
  const reset = new RegExp(`^${flag}\\s*(?:\\+|-|\\|\\||&&)?=(?![=>])`);
  return statements.some((statement) => {
    if (LOG_ONLY.test(statement)) return false;
    if (reset.test(statement)) return false;
    // A bare return hands back a value and records nothing: `return;`,
    // `return null;`, `return ok;`, `return false;`. A return of a call hands
    // the caller a result, so it is a record: `return res.status(500).json(...)`
    // is the failure answered, and `return next(error)` is it propagated.
    if (/^return\b/.test(statement) && !statement.includes("(")) return false;
    return true;
  });
}

// Is the flag acted on after the catch? Only a condition counts - if, while, a
// ternary - and only when the branch it controls does something other than log.
// A plain return or a mention inside a log line is not a record of the loss.
function flagActedOn(code, from, to, flag) {
  const tail = code.slice(from, to);
  const word = new RegExp(`\\b${flag}\\b`);
  const conditions = /(?:if|while)\s*\(/g;
  let m;
  while ((m = conditions.exec(tail))) {
    const open = m.index + m[0].length - 1;
    const close = matching(tail, open, "(", ")");
    if (close < 0) continue;
    if (!word.test(tail.slice(open + 1, close))) continue;
    let at = close + 1;
    while (at < tail.length && /\s/.test(tail[at])) at++;
    let branch;
    if (tail[at] === "{") {
      const end = matching(tail, at, "{", "}");
      branch = end < 0 ? "" : tail.slice(at + 1, end);
    } else {
      const end = tail.indexOf(";", at);
      branch = tail.slice(at, end < 0 ? undefined : end);
    }
    if (branchRecords(branch, flag)) return true;
  }
  // A ternary whose condition reads the flag: `status: failed === 0 ? "Success"
  // : "Failed"` records the failure in the row it writes. Judge the statement
  // the ternary sits in, so a ternary inside a log line stays a log line.
  const questions = /\?(?![.?])/g;
  while ((m = questions.exec(tail))) {
    const before = tail.slice(0, m.index);
    const start = Math.max(
      before.lastIndexOf(";"),
      before.lastIndexOf("{"),
      before.lastIndexOf("}"),
      before.lastIndexOf(",")
    );
    const condition = before.slice(start + 1);
    if (!word.test(condition)) continue;
    const end = tail.indexOf(";", m.index);
    const statement = tail.slice(start + 1, end < 0 ? undefined : end);
    if (!LOG_ONLY.test(statement.trim()) && !/^return\b/.test(statement.trim())) return true;
  }
  return false;
}

// True when the catch swallows: it logs and/or sets flags, and no condition
// after it acts on those flags. A flag that only a logger reads, or that is
// read outside this function, is not the failure being recorded.
function catchSwallows(body, code, afterOffset, scopeEnd) {
  // `.catch((e) => logger.error(e))` is an arrow, not a statement list: judge
  // what the arrow returns.
  const inner = body
    .replace(/^\s*(?:async\s*)?\([^)]*\)\s*=>\s*/, "")
    .replace(/^\s*[\w$]+\s*=>\s*/, "");
  const statements = inner
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const flags = [];
  for (const statement of statements) {
    if (LOG_ONLY.test(statement)) continue;
    const assignment = statement.match(ASSIGNMENT);
    if (assignment) {
      flags.push(assignment[1].split(".")[0]);
      continue;
    }
    // Anything else - a call that is not a logger, a return, a rethrow the
    // pattern above already caught - is the failure being handled.
    return false;
  }
  if (flags.length === 0) return true;
  return !flags.some((flag) => flagActedOn(code, afterOffset, scopeEnd, flag));
}

function swallowingCatch(masked, code, lines, index, offset, callClose, scopeEnd) {
  // `.catch(logger.error)` after the call is a catch clause written shorter.
  if (typeof callClose === "number" && callClose > offset) {
    let after = callClose + 1;
    while (after < masked.length && /\s/.test(masked[after])) after++;
    if (masked.startsWith(".catch", after)) {
      const open = masked.indexOf("(", after);
      const end = open < 0 ? -1 : matching(masked, open, "(", ")");
      if (end > open) {
        const body = code.slice(open + 1, end);
        if (!RETHROW.test(body) && catchSwallows(body, code, end + 1, scopeEnd)) {
          return normalise(body).slice(0, 140);
        }
      }
    }
  }

  const indent = lines[index].match(/^\s*/)[0].length;
  let tryLine = -1;
  for (let i = index - 1; i >= 0; i--) {
    const m = lines[i].match(/^(\s*)try\s*\{\s*$/);
    if (m) {
      if (m[1].length < indent) {
        tryLine = i;
        break;
      }
      continue;
    }
    const declaration = lines[i].match(/^\s*(?:export\s+)?(?:async\s+)?(?:function|const|let|var)\b/);
    if (declaration && lines[i].match(/^\s*/)[0].length < indent) break;
  }
  if (tryLine < 0) return null;

  const open = masked.indexOf("{", lineOffset(lines, tryLine));
  if (open < 0) return null;
  const close = matching(masked, open, "{", "}");
  if (close < 0) return null;
  // The write has to be inside the try, not after it: a write below the catch
  // is not the one that catch would swallow.
  if (offset > close) return null;
  const rest = masked.slice(close + 1);
  const catchMatch = rest.match(/^\s*catch\s*(?:\([^)]*\))?\s*\{/);
  if (!catchMatch) return null;
  const catchOpen = close + 1 + catchMatch[0].length - 1;
  const catchClose = matching(masked, catchOpen, "{", "}");
  if (catchClose < 0) return null;
  const body = code.slice(catchOpen + 1, catchClose);
  if (RETHROW.test(body)) return null;
  if (!catchSwallows(body, code, catchClose + 1, scopeEnd)) return null;
  return normalise(body).slice(0, 140);
}

// ---------------------------------------------------------------------------
// The scan
// ---------------------------------------------------------------------------

// Every call site this reader can see: client.model.method, client["model"]
// .method, a destructured model, a method pulled off a model. The client may be
// reached through a dotted path (deps.prisma, input.tx) as long as the segment
// before the model is a name this file knows.
const DOTTED = /((?:[\w$]+\s*\.\s*)*[\w$]+)\s*\.\s*(updateMany|deleteMany|update|delete)\s*\(/g;
// The bracket's string is blanked in the masked copy, so the model name is read
// back from the real text at the same offset.
const BRACKETED =
  /((?:[\w$]+\s*\.\s*)*[\w$]+)\s*\[\s*["'][^"']*["']\s*\]\s*\.\s*(updateMany|deleteMany|update|delete)\s*\(/g;
const BRACKET_NAME = /\[\s*["']([\w$]+)["']\s*\]/;

function callSites(masked, code, aliases) {
  const sites = [];
  const seen = new Set();
  const add = (index, model, method, full) => {
    if (!model) return;
    const key = `${index}:${method}`;
    if (seen.has(key)) return;
    seen.add(key);
    sites.push({ index, model, method, full });
  };
  const resolve = (segments) => {
    if (segments.length === 1) return aliases.models.get(segments[0]) || null;
    const model = segments[segments.length - 1];
    const client = segments[segments.length - 2];
    return aliases.clients.has(client) ? model : null;
  };

  let m;
  BRACKETED.lastIndex = 0;
  while ((m = BRACKETED.exec(masked))) {
    const name = BRACKET_NAME.exec(code.slice(m.index, m.index + m[0].length));
    if (!name) continue;
    add(m.index, resolve(m[1].split(".").map((s) => s.trim()).concat(name[1])), m[2], m[0]);
  }
  DOTTED.lastIndex = 0;
  while ((m = DOTTED.exec(masked))) {
    add(m.index, resolve(m[1].split(".").map((s) => s.trim())), m[2], m[0]);
  }
  for (const [name, alias] of aliases.methods) {
    const re = new RegExp("(^|[^\\w$.])" + name + "\\s*\\(", "g");
    while ((m = re.exec(masked))) {
      const at = m.index + m[1].length;
      add(at, alias.model, alias.method, masked.slice(at, m.index + m[0].length));
    }
  }
  return sites.sort((a, b) => a.index - b.index);
}

function scanFile(relative, source, findings, state = []) {
  const code = stripComments(source);
  const masked = blankStrings(code);
  const lines = masked.split("\n");
  const lineOf = lineIndex(code);
  const aliases = collectAliases(masked);
  scanStateFile(relative, code, masked, lines, lineOf, state);

  for (const site of callSites(masked, code, aliases)) {
    const { index: at, model, method, full } = site;
    const open = at + full.length - 1;
    const close = matching(masked, open, "(", ")");
    if (close < 0) continue;

    const line = lineOf(at);
    const index = line - 1;
    const scope = enclosingFunction(masked, lines, index, at);
    const statement = normalise(code.slice(at, close + 1));

    // The call's argument has to be an object literal before its where and data
    // can be read. When it is not, say so rather than skipping it.
    let arg = open + 1;
    while (arg < masked.length && /\s/.test(masked[arg])) arg++;
    if (masked[arg] !== "{") {
      findings.push({
        rule: PLURAL.has(method) ? "A" : "B",
        file: relative,
        line,
        fn: qualifiedName(lines, scope.name, lineIndexOf(lines, scope.start)),
        model,
        method,
        statement,
        unreadable: "the call's argument is not an object literal",
      });
      continue;
    }

    const entries = objectEntries(masked, code, arg);
    const whereEntry = entries.find((entry) => entry.key === "where");
    const dataEntry = entries.find((entry) => entry.key === "data");

    const where = !whereEntry
      ? { readable: true, guarded: false, unconditional: true }
      : whereEntry.valueAt >= 0 && masked[whereEntry.valueAt] === "{"
        ? readWhere(masked, code, whereEntry.valueAt)
        : { readable: false, guarded: true };

    const data = !dataEntry
      ? { readable: true, state: false }
      : dataEntry.valueAt >= 0 && masked[dataEntry.valueAt] === "{"
        ? readData(masked, code, dataEntry.valueAt)
        : { readable: false, state: true };

    if (!where.guarded && !data.state) continue;

    // The variable the result lands in. It is not always the nearest text: a
    // ternary (`const r = cond ? { count: 0 } : await prisma.x.updateMany(...)`)
    // declares it before the branch. Take the last declaration in the statement,
    // and only when no `;` separates it from the call.
    const before = code.slice(Math.max(0, at - 500), at);
    let declared = null;
    const declaration = /(?:const|let|var)\s+([\w$]+)\s*=/g;
    let decl;
    while ((decl = declaration.exec(before))) declared = decl;
    const gap = declared ? before.slice(declared.index) : "";
    const assigned = declared && !gap.includes(";") && !gap.includes("=>") ? [null, declared[1]] : null;
    const destructured = /(?:const|let|var)\s*\{[^}]*\bcount\b[^}]*\}\s*=\s*(?:await\s+)?$/.test(before);
    const unreadable =
      (where.readable ? "" : "the where clause is not an object literal") ||
      (data.readable ? "" : "the data is not an object literal") ||
      null;

    if (PLURAL.has(method)) {
      if (readsCount(code, close + 1, scope.end, assigned ? assigned[1] : null, destructured)) continue;
      // A write that requires the field it sets to be absent, or to be outside
      // a set it is moving the field out of, is a compare-and-set: a zero match
      // means the field already holds the value this write would have put
      // there. The transition is done, not lost, and there is no count to read.
      // The guard has to name the field the data sets; a guard on some other
      // field leaves the write this one makes unrecorded, and stays a finding.
      const absent =
        whereEntry && whereEntry.valueAt >= 0 && masked[whereEntry.valueAt] === "{"
          ? absentGuards(masked, code, whereEntry.valueAt)
          : [];
      // Only a field the write puts a value into counts. Clearing a field
      // (`deletedAt: null`) is not the transition this write makes, and a write
      // that clears the very field its where requires to be absent says nothing
      // about whether its own change landed.
      const setFields =
        dataEntry && dataEntry.valueAt >= 0 && masked[dataEntry.valueAt] === "{"
          ? objectEntries(masked, code, dataEntry.valueAt)
              .filter(
                (entry) =>
                  entry.key !== null &&
                  !isAbsenceCondition(entry.value) &&
                  normalise(entry.value) !== "null"
              )
              .map((entry) => entry.key)
          : [];
      if (absent.some((field) => setFields.includes(field))) continue;
      findings.push({
        rule: "A",
        file: relative,
        line,
        fn: qualifiedName(lines, scope.name, lineIndexOf(lines, scope.start)),
        model,
        method,
        statement,
        unreadable,
      });
    } else if (SINGULAR.has(method)) {
      const caught = swallowingCatch(masked, code, lines, index, at, close, scope.end);
      if (!caught) continue;
      findings.push({
        rule: "B",
        file: relative,
        line,
        fn: qualifiedName(lines, scope.name, lineIndexOf(lines, scope.start)),
        model,
        method,
        statement,
        caught,
        unreadable,
      });
    }
  }
}

function collect(rootDir, roots) {
  const files = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === "dist" || entry.name === ".next") continue;
        walk(full);
      } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) {
        files.push(full);
      }
    }
  };
  for (const root of roots) walk(path.resolve(rootDir, root));
  return files;
}


// ---------------------------------------------------------------------------
// Rule C: a state transition writes what the value implies
//
// A declared (model, field, value) carries fields that value cannot be read
// without: an order whose refundStatus says "refunded" but whose refundNote
// still explains a manual refund is two answers in one row. This is the same
// instrument as A and B pointed at a state transition instead of a count, and
// it is advisory only: it never changes the exit code.
//
// The table is data, and it is keyed on model AND field on purpose. A field
// name alone is not a vocabulary: order_cases.refundStatus means something
// else, and a name grep would report half the repo for using the same word.
//
// What it cannot do:
//  - prove the write reached the database; a failed write leaves no row to read
//  - see a state left stale by a write that never happened at all
//  - see ordering between two writes in one function
//  - read a value computed beyond recognition. Those are reported as
//    unprovable with a count, never skipped: the unprovable count is the health
//    of this rule, and it has to be watched before the rule is enforced.
const STATE_TRANSITIONS = [
  {
    model: "orders",
    field: "refundStatus",
    value: "refunded",
    implies: [
      { field: "refundOwedMinor", must: "null" },
      { field: "refundNote", must: "null" },
      { field: "refundedMinor", must: "set" },
    ],
  },
  {
    model: "orders",
    field: "refundStatus",
    value: "manual",
    implies: [
      { field: "refundOwedMinor", must: "set" },
      { field: "refundNote", must: "set" },
    ],
  },
];

// create counts: a row born in a state has to be born with what the state says.
const STATE_METHODS = new Set(["create", "createMany", "update", "updateMany", "upsert"]);
const STATE_CALL =
  /((?:[\w$]+\s*\.\s*)*[\w$]+)\s*(?:\[\s*["'][^"']*["']\s*\])?\s*\.\s*(createMany|create|updateMany|update|upsert)\s*\(/g;

const lastSegment = (prefix) => {
  const parts = prefix.split(".").map((part) => part.trim()).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : "";
};

function stateDataObjects(masked, code, open) {
  // The data object of a create/update, and both halves of an upsert.
  let arg = open + 1;
  while (arg < masked.length && /\s/.test(masked[arg])) arg++;
  if (masked[arg] !== "{") return [];
  const entries = objectEntries(masked, code, arg);
  const out = [];
  for (const entry of entries) {
    if (entry.key === "data" && entry.valueAt >= 0 && masked[entry.valueAt] === "{") {
      out.push(entry.valueAt);
    }
    if (entry.key === "create" || entry.key === "update") {
      if (entry.valueAt >= 0 && masked[entry.valueAt] === "{") {
        const nested = objectEntries(masked, code, entry.valueAt);
        const data = nested.find((item) => item.key === "data");
        if (data && data.valueAt >= 0 && masked[data.valueAt] === "{") out.push(data.valueAt);
      }
    }
  }
  return out;
}


// Other writes in this function that set the field the finding says is missing.
// Same model, same enclosing function, any method: this is how a state transition
// written as a pair looks to a reader that sees one write at a time.
function supplierLines(masked, code, lineOf, scope, model, at, field) {
  const lines = [];
  const scopeText = masked.slice(scope.start, scope.end);
  for (const other of callSitesRaw(scopeText)) {
    if (!STATE_METHODS.has(other.method)) continue;
    if (other.model !== model) continue;
    const otherAt = other.at + scope.start;
    if (otherAt === at) continue;
    for (const dataAt of stateDataObjects(masked, code, other.open + scope.start)) {
      const entries = objectEntries(masked, code, dataAt);
      if (entries.some((entry) => entry.key === field)) {
        const line = lineOf(otherAt);
        if (!lines.includes(line)) lines.push(line);
      }
    }
  }
  return lines;
}

function scanStateFile(relative, code, masked, lines, lineOf, state) {
  for (const site of callSitesRaw(masked)) {
    const { at, model, method } = site;
    if (!STATE_METHODS.has(method)) continue;
    const transition = STATE_TRANSITIONS.filter((item) => item.model === model);
    if (transition.length === 0) continue;

    const open = site.open;
    const close = matching(masked, open, "(", ")");
    if (close < 0) continue;
    const scope = enclosingFunction(masked, lines, lineOf(at) - 1, at);
    const fn = qualifiedName(lines, scope.name, lineIndexOf(lines, scope.start));
    const statement = normalise(code.slice(at, close + 1));

    const seenHere = new Set();
    for (const dataAt of stateDataObjects(masked, code, open)) {
      const entries = objectEntries(masked, code, dataAt);
      for (const declared of transition) {
        const valueEntry = entries.find((entry) => entry.key === declared.field);
        if (!valueEntry) continue;
        const seenKey = `${at}:${dataAt}:${declared.field}`;
        if (seenHere.has(seenKey)) continue;
        seenHere.add(seenKey);
        const raw = (valueEntry.value || "").trim();
        const literal = raw.match(/^"([^"]*)"$/);
        if (!literal) {
          state.push({
            file: relative,
            line: lineOf(at),
            fn,
            model,
            method,
            statement,
            unprovable: `${declared.field} is computed here, so the fields ${declared.field} implies cannot be checked`,
          });
          continue;
        }
        if (literal[1] !== declared.value) continue;
        const missing = [];
        for (const implied of declared.implies) {
          const set = entries.find((entry) => entry.key === implied.field);
          if (!set) {
            missing.push(`${implied.field} ${implied.must === "null" ? "null" : "set"}`);
            continue;
          }
          const value = (set.value || "").trim();
          if (implied.must === "null" && value !== "null") missing.push(`${implied.field} null`);
          if (implied.must === "set" && (value === "null" || value === "undefined" || value === "")) {
            missing.push(`${implied.field} set`);
          }
        }
        if (missing.length === 0) continue;
        // A state transition is often a pair: the amount is recorded by one
        // write and the status closed by another, in the same transaction. Before
        // reporting the second half as a missing field, look for a write in this
        // same function that supplies it. When one is found the pair is named;
        // when none is, the finding says so rather than claiming the field is
        // absent, because a helper called here can supply it and this reader does
        // not follow a helper into its body.
        const suppliers = missing.map((field) => ({
          field: field.split(" ")[0],
          at: supplierLines(masked, code, lineOf, scope, model, at, field.split(" ")[0]),
        }));
        const named = suppliers.filter((item) => item.at.length > 0);
        state.push({
          file: relative,
          line: lineOf(at),
          fn,
          model,
          method,
          statement,
          missing: `writes ${model}.${declared.field} "${declared.value}" without ${missing.join(", ")}`,
          supplied: named.map((item) => `${item.field} at ${item.at.join(", ")}`).join("; "),
          needsPairCheck: suppliers.length > 0,
        });
      }
    }
  }
}

// Every call site whose model this file can name, whatever the method.
function callSitesRaw(masked) {
  const sites = [];
  const seen = new Set();
  let m;
  STATE_CALL.lastIndex = 0;
  while ((m = STATE_CALL.exec(masked))) {
    const open = m.index + m[0].length - 1;
    if (seen.has(open)) continue;
    seen.add(open);
    const bracket = m[0].match(/\[\s*["']([\w$]+)["']\s*\]/);
    sites.push({
      at: m.index,
      open,
      model: bracket ? bracket[1] : lastSegment(m[1]),
      method: m[2],
      full: m[0],
    });
  }
  return sites;
}

function scan({ rootDir = process.cwd(), roots = defaultRoots(), allow = ALLOW } = {}) {
  const findings = [];
  const state = [];
  for (const file of collect(rootDir, roots)) {
    const relative = path.relative(rootDir, file).split(path.sep).join("/");
    scanFile(relative, fs.readFileSync(file, "utf8"), findings, state);
  }

  const problems = [];
  const used = new Map();
  for (const finding of findings) {
    const matches = allow.filter(
      (entry) =>
        entry.rule === finding.rule &&
        entry.file === finding.file &&
        entry.fn === finding.fn &&
        entry.stmt === finding.statement
    );
    if (matches.length > 1) {
      problems.push(`two entries cover ${finding.file}:${finding.line} in ${finding.fn}`);
    }
    finding.allow = matches[0] || null;
    if (finding.allow) used.set(finding.allow, (used.get(finding.allow) || 0) + 1);
  }
  for (const entry of allow) {
    const count = used.get(entry) || 0;
    if (count === 0) {
      problems.push(
        `dead entry: ${entry.file} in ${entry.fn} matches no finding - the write is gone, or was never there`
      );
    } else if (count > 1) {
      problems.push(
        `ambiguous entry: ${entry.file} in ${entry.fn} matches ${count} findings - one of them is covered unread`
      );
    }
    if (!entry.reason || !entry.reason.trim()) {
      problems.push(`entry without a reason: ${entry.file} in ${entry.fn}`);
    }
  }

  const counts = {};
  for (const rule of ["A", "B"]) {
    const set = findings.filter((finding) => finding.rule === rule);
    const unlisted = set.filter((finding) => !finding.allow);
    counts[rule] = { found: set.length, allowed: set.length - unlisted.length, unlisted: unlisted.length };
  }
  counts.C = {
    found: state.length,
    missing: state.filter((item) => item.missing).length,
    unprovable: state.filter((item) => item.unprovable).length,
  };
  return { findings, problems, counts, allow, state };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function report(result, { strict = false, json = false } = {}) {
  const unlistedAll = result.findings.filter((finding) => !finding.allow).length;
  if (json) {
    console.log(
      JSON.stringify(
        {
          counts: result.counts,
          problems: result.problems,
          findings: result.findings.map((finding) => ({
            rule: finding.rule,
            file: finding.file,
            line: finding.line,
            fn: finding.fn,
            model: finding.model,
            method: finding.method,
            allowed: Boolean(finding.allow),
            reason: finding.allow ? finding.allow.reason : null,
            unreadable: finding.unreadable || null,
            caught: finding.caught || null,
            statement: finding.statement,
          })),
          state: result.state.map((item) => ({
            file: item.file,
            line: item.line,
            fn: item.fn,
            model: item.model,
            method: item.method,
            missing: item.missing || null,
            unprovable: item.unprovable || null,
            statement: item.statement,
          })),
        },
        null,
        2
      )
    );
    return result.problems.length > 0 || (strict && unlistedAll > 0) ? 1 : 0;
  }

  for (const rule of ["A", "B"]) {
    const set = result.findings.filter((finding) => finding.rule === rule);
    const unlisted = set.filter((finding) => !finding.allow);
    console.log(
      `\nrule ${rule}: ${set.length} found, ${set.length - unlisted.length} allow-listed, ${unlisted.length} unlisted`
    );
    for (const finding of unlisted) {
      console.log(
        `  UNLISTED ${finding.file}:${finding.line}  ${finding.model}.${finding.method}  (${finding.fn})`
      );
      console.log(`      ${finding.statement.slice(0, 180)}`);
      if (finding.unreadable) console.log(`      cannot read: ${finding.unreadable}`);
      if (finding.caught) console.log(`      catch: ${finding.caught}`);
    }
    for (const finding of set.filter((item) => item.allow)) {
      // The reason is printed where the decision is read, not only in the file.
      // An entry whose justification is half true is visible here, beside the
      // write it covers, and the whole statement is printed for the same reason.
      console.log(`  allowed  ${finding.file}:${finding.line}  ${finding.model}.${finding.method}  (${finding.fn})`);
      console.log(`      ${finding.statement.slice(0, 180)}`);
      console.log(`      reason: ${finding.allow.reason}`);
    }
  }

  // Rule C is advisory: it is printed and counted, never enforced.
  const state = result.state || [];
  const missing = state.filter((item) => item.missing);
  const unprovable = state.filter((item) => item.unprovable);
  console.log(
    `\nrule C (advisory): ${state.length} writers found, ${missing.length} needing the pair checked, ${unprovable.length} unprovable`
  );
  for (const item of missing) {
    console.log(`  NEEDS-PAIR ${item.file}:${item.line}  (${item.fn})  ${item.missing}`);
    console.log(`      ${item.statement.slice(0, 180)}`);
    console.log(
      item.supplied
        ? `      the same function writes ${item.supplied} - check the pair before calling this a missing field`
        : "      no other write in this function supplies it; a helper called here may - check the pair before calling this a missing field",
    );
  }
  for (const item of unprovable) {
    console.log(`  UNPROVABLE ${item.file}:${item.line}  (${item.fn})  ${item.unprovable}`);
  }

  console.log(
    `\nallow-list: ${result.allow.length} entries, ${result.problems.length === 0 ? "all matched" : "problems below"}`
  );
  for (const problem of result.problems) console.log(`  PROBLEM ${problem}`);
  return result.problems.length > 0 || (strict && unlistedAll > 0) ? 1 : 0;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  process.exit(report(scan(), { strict: args.includes("--strict"), json: args.includes("--json") }));
}

module.exports = {
  scan,
  scanFile,
  report,
  defaultRoots,
  ALLOW,
  SELECTOR_KEY,
  STATE_NAME,
  readWhere,
  readData,
  collectAliases,
  enclosingFunction,
  readsCount,
  swallowingCatch,
  blankStrings,
  normalise,
};
