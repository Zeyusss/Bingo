import { requireBrowserOrigin } from "@packages/middleware/require-browser-origin";
import { adminWriteLimiter } from "../middleware/write-limiter";
import express, { Router } from "express";
import { rateLimit, ipKeyGenerator } from "express-rate-limit";
import { RedisRateLimitStore } from "@packages/libs/redis/rate-limit-store";
import {
  getRevenue,
  getDeviceUsage,
  getWorldActivity,
  getSystemStats,
  getResourceMonitor,
  getAllProducts,
  getAllEvents,
  getAllAdmins,
  addNewAdmin,
  getAllCustomizations,
  getPlatformFeeRate,
  updatePlatformFeeRate,
  getAllUsers,
  getAllSellers,
  blockUser,
  deleteUser,
  updateUser,
  blockSeller,
  deleteSeller,
  updateSeller,
  demoteSellerToUser,
  promoteUserToSeller,
  restoreUser,
  restoreSeller,
  getUserDetails,
  getSellerDetails,
  repairVerificationStatus,
  promoteSellerToAdmin,
  getConfig,
  addCategory,
  addSubcategory,
  deleteCategory,
  deleteSubcategory,
  reorderCategories,
  reorderSubcategories,
  moveSubcategory,
  getPendingVerifications,
  getVerificationDetails,
  reviewVerification,
  getVerificationStats,
  getVerificationHistory,
  getReportedReviews,
  getAdminChats,
  getModerationBlocks,
  getAdminChatMessages,
  getAuditLogs,
  getHiddenReviews,
  hideReview,
  deleteReviewAsAdmin,
  getAllNotifications,
  getUserNotifications,
  markNotificationAsRead,
  markAllNotificationsAsRead,
  deleteNotification,
  markUserNotificationAsRead,
  markAllUserNotificationsAsRead,
  deleteUserNotification,
  deleteAllReadUserNotifications,
  deleteAllReadAdminNotifications,
  getAllSliders,
  createSlider,
  updateSlider,
  deleteSlider,
  reorderSliders,
  uploadSliderImage,
  getWithdrawalMinimum,
  getShippingZoneAudit,
  updateShippingZoneRate,
  updateShippingPairOverride,
  seedShippingZones,
  createShippingZone,
  updateShippingZone,
  deleteShippingZone,
  moveShippingZone,
  updateWithdrawalMinimum,
  getPayoutDestinationHold,
  updatePayoutDestinationHold,
  getWithdrawalsOpen,
  getTrustLadder,
  updateTrustLadder,
  updateSellerReleaseDelay,
  releasePayoutDestinationHold,
  updateWithdrawalsOpen,
} from "../controllers/admin";
import isAuthenticated from "@packages/middleware/isAuthenticated";
import isAuthenticatedFresh from "@packages/middleware/isAuthenticatedFresh";
import { hasUserAccount, isAdmin } from "@packages/middleware/authorizeRoles";
import { requireRecentAdminMfa } from "@packages/middleware/requireRecentAdminMfa";
import cronJobsRouter from "./cron-jobs.routes";
import { requireCsrf } from "@packages/middleware/csrf";

const router: Router = express.Router();

// Row 299: the double-submit token auth-service has carried since row 297, scoped
// to the role each route already guards. The names are the ones
// scripts/check-route-guards.js reads, so a route added without one fails there
// instead of shipping the gap. The buyer notification routes on this mount take
// userCsrf: the actor is the customer whose notifications they are, not the admin
// whose mount they happen to live on.
const userCsrf = requireCsrf(["user"]);
const adminCsrf = requireCsrf(["admin"]);

router.get("/dashboard/revenue", isAuthenticated, isAdmin, getRevenue);
router.get("/dashboard/device-usage", isAuthenticated, isAdmin, getDeviceUsage);
router.get(
  "/dashboard/world-activity",
  isAuthenticated,
  isAdmin,
  getWorldActivity,
);
router.get("/dashboard/system-stats", isAuthenticated, isAdmin, getSystemStats);
router.get(
  "/dashboard/resource-monitor",
  isAuthenticated,
  isAdmin,
  getResourceMonitor,
);
router.get("/get-all-products", isAuthenticated, isAdmin, getAllProducts);
// Review moderation: a seller's report never hides a review by itself; an admin
// hides it (out of the list and the rating, still on record) or deletes it.
router.get("/reviews/reported", isAuthenticated, isAdmin, getReportedReviews);
router.get("/chats", isAuthenticated, isAdmin, getAdminChats);

// What the chat guard refused. Read-only, and the only reader of the collection: no chat path reads
// it, so a blocked message cannot appear in a conversation.
//
// Sixty a minute per admin account, the same shape and the same budget as the chat reads below: an
// operator paging through refusals is the normal caller and a loop is what this bounds. A named
// limiter rather than a baseline entry, because the baseline's basis is an edge limiter and an
// authenticated admin read reaches the database behind nothing else.
const adminModerationBlocksReadRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  store: new RedisRateLimitStore("admin-moderation-blocks-read"),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: any) =>
    `user-${req.user?.id ?? ipKeyGenerator(String(req.ip ?? ""), 56)}`,
  message: {
    success: false,
    message: "Too many moderation reads. Please wait a minute and try again.",
    retryAfter: 60,
  },
});
router.get(
  "/moderation/blocks",
  isAuthenticated,
  isAdmin,
  adminModerationBlocksReadRateLimiter,
  getModerationBlocks,
);
// A read that writes: opening a conversation records an admin audit row, so it
// carries its own origin check - the backstop passes GET by design. See
// packages/middleware/require-browser-origin.ts.
// Sixty a minute per admin account. Opening a conversation reads a page of
// messages and records the read, so an operator paging through chats is the
// normal caller and a loop is what this bounds; the audit row is the write that
// makes the bucket worth having. Keyed on the account after the guards.
router.get(
  "/chats/:conversationId/messages",
  isAuthenticated,
  isAdmin,
  requireBrowserOrigin,
  rateLimit({
    windowMs: 60 * 1000,
    max: 60,
    store: new RedisRateLimitStore("admin-chat-read"),
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req: any) =>
      `user-${req.user?.id ?? ipKeyGenerator(String(req.ip ?? ""), 56)}`,
    message: {
      success: false,
      message: "Too many chat reads. Please wait a minute and try again.",
      retryAfter: 60,
    },
  }),
  getAdminChatMessages
);
router.get("/audit-logs", isAuthenticated, isAdmin, getAuditLogs);
router.get("/reviews/hidden", isAuthenticated, isAdmin, getHiddenReviews);
router.post("/reviews/hide", isAuthenticatedFresh, isAdmin, adminCsrf, adminWriteLimiter, hideReview);
router.post("/reviews/delete", isAuthenticatedFresh, isAdmin, adminCsrf, adminWriteLimiter, deleteReviewAsAdmin);
router.get("/get-all-events", isAuthenticated, isAdmin, getAllEvents);
router.get("/get-all-admins", isAuthenticated, isAdmin, getAllAdmins);
router.post("/add-new-admin", isAuthenticatedFresh, isAdmin, adminCsrf, adminWriteLimiter, requireRecentAdminMfa, addNewAdmin);
router.get("/get-all-users", isAuthenticated, isAdmin, getAllUsers);
router.get("/get-all-sellers", isAuthenticated, isAdmin, getAllSellers);
router.post("/sellers/:sellerId/block", isAuthenticatedFresh, isAdmin, adminCsrf, adminWriteLimiter, blockSeller);
router.post(
  "/sellers/:sellerId/demote-to-user",
  isAuthenticatedFresh,
  isAdmin,
  adminCsrf,
  adminWriteLimiter,
  demoteSellerToUser,
);
router.post(
  "/sellers/:sellerId/promote-to-admin",
  isAuthenticatedFresh,
  isAdmin,
  adminCsrf,
  adminWriteLimiter,
  requireRecentAdminMfa,
  promoteSellerToAdmin,
);
router.delete("/sellers/:sellerId", isAuthenticatedFresh, isAdmin, adminCsrf, adminWriteLimiter, deleteSeller);
router.put("/sellers/:sellerId", isAuthenticatedFresh, isAdmin, adminCsrf, adminWriteLimiter, updateSeller);
router.patch(
  "/sellers/:sellerId/restore",
  isAuthenticatedFresh,
  isAdmin,
  adminCsrf,
  adminWriteLimiter,
  restoreSeller,
);
// The customization list is admin data like every read above it; this route was
// the one registered without the guards its neighbours carry.
// A settings list an admin screen reads on load and after each save: sixty a
// minute is a page reloaded far more often than a person reloads it, so what this
// bounds is a loop. Its own bucket, keyed on the admin account after the guards.
//
// Named and built here rather than written inline in the chain, which is the
// shape order.routes.ts's reconciliation limiter uses: the analyzer credits
// neither form, so the shape is chosen for the code - a limiter with a name is a
// limiter a spec can assert by name and a reviewer can find.
const adminCustomizationsReadRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 60,
  store: new RedisRateLimitStore("admin-customizations-read"),
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req: any) =>
    `user-${req.user?.id ?? ipKeyGenerator(String(req.ip ?? ""), 56)}`,
  message: {
    success: false,
    message: "Too many customization reads. Please wait a minute and try again.",
    retryAfter: 60,
  },
});
router.get(
  "/get-all",
  isAuthenticated,
  isAdmin,
  adminCustomizationsReadRateLimiter,
  getAllCustomizations,
);
// The platform's commission rate. Reading it is admin data; writing it is a
// money action, so the write carries the fresh-auth guard, the write limiter and
// the CSRF check every other admin write carries, and it is audited.
//
// The read carries its own bucket, keyed on the account after the guards, the
// same shape as the chat read above: the card asks once when it loads, so an
// authenticated loop is what this bounds and an operator opening the page twice
// never sees it.
//
// It is written in the chain rather than as a shared limiter for a reason the
// PATCH below shows: the scan that flagged this route does not follow a limiter
// passed as a named reference, even when it sits in the same chain - the PATCH
// carries `adminWriteLimiter` and is flagged too. That is a limit of the scan,
// not of the route. The GET needed a limiter regardless, because it had none at
// all, and this is the form the scan can see.
router.get(
  "/platform-fee-rate",
  isAuthenticated,
  isAdmin,
  rateLimit({
    windowMs: 60 * 1000,
    max: 60,
    store: new RedisRateLimitStore("admin-rate-read"),
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req: any) =>
      `user-${req.user?.id ?? ipKeyGenerator(String(req.ip ?? ""), 56)}`,
    message: {
      success: false,
      message: "Too many rate reads. Please wait a minute and try again.",
      retryAfter: 60,
    },
  }),
  getPlatformFeeRate,
);
router.patch(
  "/platform-fee-rate",
  isAuthenticatedFresh,
  isAdmin,
  adminCsrf,
  adminWriteLimiter,
  // The multiplier every future payout is computed from, changed in one call: a password-only
  // session is refused by the guards above and a session that proved a factor once is not
  // enough either, because a twelve-hour session is not the person at the keyboard now. This
  // is the same rule the other money routes carry - a code entered in the last fifteen minutes.
  requireRecentAdminMfa,
  updatePlatformFeeRate,
);
// The smallest withdrawal a seller may ask for, beside the commission rate because both are the
// platform's own money settings. The GET has a limiter in the chain for the reason the rate read
// does; the PATCH carries the same fresh-session, CSRF and recent-factor guards, because lowering
// a floor to zero is a money decision and a twelve-hour session is not the person at the keyboard.
router.get(
  "/withdrawal-minimum",
  isAuthenticated,
  isAdmin,
  rateLimit({
    windowMs: 60 * 1000,
    max: 60,
    store: new RedisRateLimitStore("admin-withdrawal-minimum-read"),
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req: any) =>
      `user-${req.user?.id ?? ipKeyGenerator(String(req.ip ?? ""), 56)}`,
    message: {
      success: false,
      message: "Too many reads. Please wait a minute and try again.",
      retryAfter: 60,
    },
  }),
  getWithdrawalMinimum,
);
// What delivery cannot price, counted on load rather than on request. A checkout refuses a
// destination it cannot price, so an unpriced zone is a wall buyers hit and nobody sees - the
// dashboard reading it unprompted is the whole point of the route.
router.get(
  "/shipping-zones/audit",
  isAuthenticated,
  isAdmin,
  rateLimit({
    windowMs: 60 * 1000,
    max: 60,
    store: new RedisRateLimitStore("admin-shipping-zone-audit-read"),
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req: any) =>
      `user-${req.user?.id ?? ipKeyGenerator(String(req.ip ?? ""), 56)}`,
    message: {
      success: false,
      message: "Too many reads. Please wait a minute and try again.",
      retryAfter: 60,
    },
  }),
  getShippingZoneAudit,
);
router.post(
  "/shipping-zones/seed",
  isAuthenticatedFresh,
  isAdmin,
  adminCsrf,
  adminWriteLimiter,
  requireRecentAdminMfa,
  seedShippingZones,
);
// The zone list is the table's rule, so adding, renaming, re-covering, moving and deleting a zone are
// five doors rather than one: each changes what a buyer is charged, and each is audited with what it
// replaced. The rate is its own door because it is the one a refused checkout points at.
router.post(
  "/shipping-zones",
  isAuthenticatedFresh,
  isAdmin,
  adminCsrf,
  adminWriteLimiter,
  requireRecentAdminMfa,
  createShippingZone,
);
router.patch(
  "/shipping-zones/:key",
  isAuthenticatedFresh,
  isAdmin,
  adminCsrf,
  adminWriteLimiter,
  requireRecentAdminMfa,
  updateShippingZone,
);
router.delete(
  "/shipping-zones/:key",
  isAuthenticatedFresh,
  isAdmin,
  adminCsrf,
  adminWriteLimiter,
  requireRecentAdminMfa,
  deleteShippingZone,
);
router.patch(
  "/shipping-zones/:key/position",
  isAuthenticatedFresh,
  isAdmin,
  adminCsrf,
  adminWriteLimiter,
  requireRecentAdminMfa,
  moveShippingZone,
);
router.patch(
  "/shipping-zones/:key/rate",
  isAuthenticatedFresh,
  isAdmin,
  adminCsrf,
  adminWriteLimiter,
  requireRecentAdminMfa,
  updateShippingZoneRate,
);
router.put(
  "/shipping-pair-overrides",
  isAuthenticatedFresh,
  isAdmin,
  adminCsrf,
  adminWriteLimiter,
  requireRecentAdminMfa,
  updateShippingPairOverride,
);
router.patch(
  "/withdrawal-minimum",
  isAuthenticatedFresh,
  isAdmin,
  adminCsrf,
  adminWriteLimiter,
  requireRecentAdminMfa,
  updateWithdrawalMinimum,
);
// How long a new payout destination waits before it can be paid: the fourth of the platform's own
// money settings, beside the other three, with the same chain. It landed as a column with a default
// and no door, so this is the door - the hold is the defence against a takeover that points a
// payout at another wallet, and the operator has to be able to lengthen it when a marketplace's
// traffic changes. The write needs a fresh session, the CSRF token, the write limiter and a factor
// entered in the last fifteen minutes, because shortening this hold is what makes an account
// takeover pay out before the seller notices.
router.get(
  "/payout-destination-hold",
  isAuthenticated,
  isAdmin,
  rateLimit({
    windowMs: 60 * 1000,
    max: 60,
    store: new RedisRateLimitStore("admin-payout-destination-hold-read"),
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req: any) =>
      `user-${req.user?.id ?? ipKeyGenerator(String(req.ip ?? ""), 56)}`,
    message: {
      success: false,
      message: "Too many reads. Please wait a minute and try again.",
      retryAfter: 60,
    },
  }),
  getPayoutDestinationHold,
);
router.patch(
  "/payout-destination-hold",
  isAuthenticatedFresh,
  isAdmin,
  adminCsrf,
  adminWriteLimiter,
  requireRecentAdminMfa,
  updatePayoutDestinationHold,
);
// Whether sellers can ask for their money at all, on the dashboard rather than in a deploy's
// environment. It is the third of the platform's own money settings and it carries the same guards
// as the other two: the read has a bucket of its own, and the write needs a fresh session, the CSRF
// token, the write limiter and a factor entered in the last fifteen minutes - closing this door
// stops every seller's payout, and opening it starts them.
//
// This is the whole of "the big admin" in this codebase: there is no separate tier above `admin`, so
// what the chain above means is that an account that can change the commission rate can flip this,
// and no seller, buyer or unauthenticated caller can.
router.get(
  "/withdrawals-open",
  isAuthenticated,
  isAdmin,
  rateLimit({
    windowMs: 60 * 1000,
    max: 60,
    store: new RedisRateLimitStore("admin-withdrawals-open-read"),
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req: any) =>
      `user-${req.user?.id ?? ipKeyGenerator(String(req.ip ?? ""), 56)}`,
    message: {
      success: false,
      message: "Too many reads. Please wait a minute and try again.",
      retryAfter: 60,
    },
  }),
  getWithdrawalsOpen,
);
router.patch(
  "/withdrawals-open",
  isAuthenticatedFresh,
  isAdmin,
  adminCsrf,
  adminWriteLimiter,
  requireRecentAdminMfa,
  updateWithdrawalsOpen,
);
// The trust ladder: the four numbers that decide which sellers wait fourteen days and which wait
// two. The waits themselves are constants - they are the shape of the decision - so what is settable
// here is who earns the fast one and how long after a delivery money can release at the earliest.
//
// The read has its own bucket for the reason the other settings reads do: the card asks once on
// load, so what this bounds is a loop. The write is a money action - it decides when every seller's
// takings become withdrawable - so it carries the fresh session, the CSRF token, the write limiter
// and a factor entered in the last fifteen minutes, and it is audited with both sets of values.
router.get(
  "/trust-ladder",
  isAuthenticated,
  isAdmin,
  rateLimit({
    windowMs: 60 * 1000,
    max: 60,
    store: new RedisRateLimitStore("admin-trust-ladder-read"),
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req: any) =>
      `user-${req.user?.id ?? ipKeyGenerator(String(req.ip ?? ""), 56)}`,
    message: {
      success: false,
      message: "Too many reads. Please wait a minute and try again.",
      retryAfter: 60,
    },
  }),
  getTrustLadder,
);
router.patch(
  "/trust-ladder",
  isAuthenticatedFresh,
  isAdmin,
  adminCsrf,
  adminWriteLimiter,
  requireRecentAdminMfa,
  updateTrustLadder,
);
// One seller's own hold, on the seller's row. It is a condition on when that shop's money becomes
// available, not a second door: the withdrawals switch and the ceiling still decide whether money
// may leave at all. Same guards as the ladder above, for the same reason.
// Clearing one destination's hold. A date write on one row, not a switch: the withdrawals switch
// and the cap still decide whether money may leave and how much, so this cannot open a door - it
// moves the day one destination opens. Fresh session, CSRF, the write limiter and a factor in the
// last fifteen minutes, because it shortens the window the destination-swap defence exists for.
router.post(
  "/payout-destinations/:methodId/release",
  isAuthenticatedFresh,
  isAdmin,
  adminCsrf,
  adminWriteLimiter,
  requireRecentAdminMfa,
  releasePayoutDestinationHold,
);
router.patch(
  "/sellers/:sellerId/release-delay",
  isAuthenticatedFresh,
  isAdmin,
  adminCsrf,
  adminWriteLimiter,
  requireRecentAdminMfa,
  updateSellerReleaseDelay,
);
// Admin Notification routes
router.get(
  "/get-all-notifications",
  isAuthenticated,
  isAdmin,
  getAllNotifications,
);
router.patch(
  "/notifications/mark-all-read",
  isAuthenticatedFresh,
  isAdmin,
  adminCsrf,
  adminWriteLimiter,
  markAllNotificationsAsRead,
);
router.delete(
  "/notifications/delete-all-read",
  isAuthenticatedFresh,
  isAdmin,
  adminCsrf,
  adminWriteLimiter,
  deleteAllReadAdminNotifications,
);
router.patch(
  "/notifications/:notificationId/read",
  isAuthenticatedFresh,
  isAdmin,
  adminCsrf,
  adminWriteLimiter,
  markNotificationAsRead,
);
router.delete(
  "/notifications/:notificationId",
  isAuthenticatedFresh,
  isAdmin,
  adminCsrf,
  adminWriteLimiter,
  deleteNotification,
);

// User Notification routes
router.get("/get-user-notifications", isAuthenticated, hasUserAccount, getUserNotifications);
router.patch(
  "/user-notifications/mark-all-read",
  isAuthenticatedFresh,
  hasUserAccount,
  userCsrf,
  adminWriteLimiter,
  markAllUserNotificationsAsRead,
);
router.delete(
  "/user-notifications/delete-all-read",
  isAuthenticatedFresh,
  hasUserAccount,
  userCsrf,
  adminWriteLimiter,
  deleteAllReadUserNotifications,
);
router.patch(
  "/user-notifications/:id/read",
  isAuthenticatedFresh,
  hasUserAccount,
  userCsrf,
  adminWriteLimiter,
  markUserNotificationAsRead,
);
router.delete(
  "/user-notifications/:id",
  isAuthenticatedFresh,
  hasUserAccount,
  userCsrf,
  adminWriteLimiter,
  deleteUserNotification,
);
router.post("/users/:userId/block", isAuthenticatedFresh, isAdmin, adminCsrf, adminWriteLimiter, blockUser);
router.delete("/users/:userId", isAuthenticatedFresh, isAdmin, adminCsrf, adminWriteLimiter, deleteUser);
router.put("/users/:userId", isAuthenticatedFresh, isAdmin, adminCsrf, adminWriteLimiter, updateUser);
router.post(
  "/users/:userId/promote-to-seller",
  isAuthenticatedFresh,
  isAdmin,
  adminCsrf,
  adminWriteLimiter,
  promoteUserToSeller,
);
router.patch("/users/:userId/restore", isAuthenticatedFresh, isAdmin, adminCsrf, adminWriteLimiter, restoreUser);
router.get("/users/:userId/details", isAuthenticated, isAdmin, getUserDetails);
router.get(
  "/sellers/:sellerId/details",
  isAuthenticated,
  isAdmin,
  getSellerDetails,
);
// The repair for a verificationStatus this build cannot read. A write, so it takes the same
// guards every other admin write does: a fresh session, the CSRF token, and the write limiter.
router.post(
  "/sellers/:sellerId/verification-status",
  isAuthenticatedFresh,
  isAdmin,
  adminCsrf,
  adminWriteLimiter,
  repairVerificationStatus,
);
router.get("/config", isAuthenticated, isAdmin, getConfig);
router.post("/config/category", isAuthenticatedFresh, isAdmin, adminCsrf, adminWriteLimiter, addCategory);
router.post("/config/subcategory", isAuthenticatedFresh, isAdmin, adminCsrf, adminWriteLimiter, addSubcategory);
router.delete(
  "/config/category/:name",
  isAuthenticatedFresh,
  isAdmin,
  adminCsrf,
  adminWriteLimiter,
  deleteCategory,
);
router.delete(
  "/config/subcategory/:category/:name",
  isAuthenticatedFresh,
  isAdmin,
  adminCsrf,
  adminWriteLimiter,
  deleteSubcategory,
);
router.put(
  "/config/categories/reorder",
  isAuthenticatedFresh,
  isAdmin,
  adminCsrf,
  adminWriteLimiter,
  reorderCategories,
);
router.put(
  "/config/subcategories/reorder",
  isAuthenticatedFresh,
  isAdmin,
  adminCsrf,
  adminWriteLimiter,
  reorderSubcategories,
);
router.put(
  "/config/subcategories/move",
  isAuthenticatedFresh,
  isAdmin,
  adminCsrf,
  adminWriteLimiter,
  moveSubcategory,
);

// Verification Management Routes
router.get(
  "/verifications/pending",
  isAuthenticated,
  isAdmin,
  getPendingVerifications,
);
router.get(
  "/verifications/stats",
  isAuthenticated,
  isAdmin,
  getVerificationStats,
);
router.get(
  "/verifications/history",
  isAuthenticated,
  isAdmin,
  getVerificationHistory,
);
router.get(
  "/verifications/:sellerId",
  isAuthenticated,
  isAdmin,
  getVerificationDetails,
);
router.post(
  "/verifications/:sellerId/review",
  isAuthenticatedFresh,
  isAdmin,
  adminCsrf,
  adminWriteLimiter,
  reviewVerification,
);

// Slider Management Routes
router.get("/sliders", isAuthenticated, isAdmin, getAllSliders);
router.post("/sliders", isAuthenticatedFresh, isAdmin, adminCsrf, adminWriteLimiter, createSlider);
// "/sliders/reorder" has to be registered before "/sliders/:sliderId", or the
// parameter route takes "reorder" as a slider id and answers 400.
router.put("/sliders/reorder", isAuthenticatedFresh, isAdmin, adminCsrf, adminWriteLimiter, reorderSliders);
router.put("/sliders/:sliderId", isAuthenticatedFresh, isAdmin, adminCsrf, adminWriteLimiter, updateSlider);
router.delete("/sliders/:sliderId", isAuthenticatedFresh, isAdmin, adminCsrf, adminWriteLimiter, deleteSlider);
router.post(
  "/sliders/upload-image",
  isAuthenticatedFresh,
  isAdmin,
  adminCsrf,
  adminWriteLimiter,
  uploadSliderImage,
);

// Cron Jobs Management Routes
router.use("/cron-jobs", cronJobsRouter);

export default router;
