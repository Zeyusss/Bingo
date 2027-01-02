import express, { Router } from "express";
import {
  deleteShop,
  editSellerProfile,
  updateShopSlug,
  followShop,
  getSellerEvents,
  getSellerInfo,
  getSellerProducts,
  isFollowing,
  restoreShop,
  unfollowShop,
  updateProfilePictures,
  uploadImage,
  createShopReview,
  getShopReviews,
  deleteShopReview,
  getUserReview,
  reportReview,
  getShopAnalytics,
  getShopRevenue,
  getShopStats,
  getShopRecentOrders,
  getShopDeviceUsage,
  getShopWorldActivity,
  getShopVisitorAnalytics,
  getShopTopSellingProducts,
  trackShopVisitor,
  createEvent,
  updateEvent,
  removeEvent,
  submitVerification,
  getVerificationStatus,
  uploadVerificationDocument,
  downloadContract,
  acceptTerms,
  sellerNotifications,
  getSellerNotifications,
  markSellerNotificationAsRead,
  markAllSellerNotificationsAsRead,
  deleteSellerNotification,
  bulkDeleteReadNotifications,
  getShopShipping,
  updateShopShippingMode,
  createShopShippingZone,
  updateShopShippingZone,
  deleteShopShippingZone,
  moveShopShippingZone,
  updateShopShippingZoneRate,
} from "../controllers/seller";
import isAuthenticated from "@packages/middleware/isAuthenticated";
import isAuthenticatedFresh from "@packages/middleware/isAuthenticatedFresh";
import { hasUserAccount, isSeller } from "@packages/middleware/authorizeRoles";

import { auditRoute } from "@packages/libs/audit/audit-log";
import { requireCsrf } from "@packages/middleware/csrf";
import { rateLimit } from "express-rate-limit";
import { sellerAccountReadOptions, sellerPublicReadOptions, sellerReportReviewOptions, sellerShopBackstopOptions, sellerShopReadOptions, sellerWriteOptions } from "../middleware/publicReadLimiter";

const router: Router = express.Router();

// Row 299: the double-submit token auth-service has carried since row 297, scoped
// to the role each route already guards. The names are the ones
// scripts/check-route-guards.js reads, so a route added without one fails there
// instead of shipping the gap. The buyer routes on this mount (follow, review,
// visit count) take userCsrf, because the actor is a customer, not the shop.
const userCsrf = requireCsrf(["user"]);
const sellerCsrf = requireCsrf(["seller"]);

// Do not widen one of these to requireCsrf(["user", "seller"]) to stop a route
// refusing. requireCsrf accepts a token for any of the roles it is given, so the
// widening silently deletes the role binding this series is about: the route still
// looks guarded, and scripts/check-route-guards.js still passes it, because the
// check is that a scoped check is present, not that its scope matches the actor.
// A route that refuses here is carrying the wrong role's check - fix the role, not
// the wrapper.

// debug endpoint removed in cleanup

router.delete("/delete", isAuthenticatedFresh, isSeller, sellerCsrf, auditRoute("shop.delete", "shop"), rateLimit(sellerWriteOptions()), deleteShop);
router.put("/restore", isAuthenticatedFresh, isSeller, sellerCsrf, auditRoute("shop.restore", "shop"), rateLimit(sellerWriteOptions()), restoreShop);
router.post("/upload-image", isAuthenticated, isSeller, sellerCsrf, rateLimit(sellerWriteOptions()), uploadImage);
router.put("/update-image", isAuthenticatedFresh, isSeller, sellerCsrf, auditRoute("shop.image_update", "shop"), rateLimit(sellerWriteOptions()), updateProfilePictures);
router.put("/edit-profile", isAuthenticatedFresh, isSeller, sellerCsrf, auditRoute("seller.profile_update", "seller"), rateLimit(sellerWriteOptions()), editSellerProfile);
router.put("/update-shop-slug", isAuthenticatedFresh, isSeller, sellerCsrf, auditRoute("shop.slug_update", "shop"), rateLimit(sellerWriteOptions()), updateShopSlug);

// The shop's own delivery table, and the switch between it and the platform's.
//
// The read is a seller read, not a public one: a shop's rates are its own until an order is priced.
// The writes carry the same fresh session, CSRF, audit row and limiter as every other shop setting -
// what a shop charges for delivery is money a buyer pays, so it is the same class of write as the
// store link or the payout destination. Every one of them is scoped to the seller's own shop inside
// the controller; the path carries no shop id, so there is nothing to guess.
router.get("/shipping", isAuthenticated, isSeller, rateLimit(sellerAccountReadOptions()), getShopShipping);
router.patch("/shipping/mode", isAuthenticatedFresh, isSeller, sellerCsrf, auditRoute("shop.shipping_mode", "shop"), rateLimit(sellerWriteOptions()), updateShopShippingMode);
router.post("/shipping/zones", isAuthenticatedFresh, isSeller, sellerCsrf, auditRoute("shop.shipping_zone_created", "shop"), rateLimit(sellerWriteOptions()), createShopShippingZone);
router.patch("/shipping/zones/:key", isAuthenticatedFresh, isSeller, sellerCsrf, auditRoute("shop.shipping_zone_updated", "shop"), rateLimit(sellerWriteOptions()), updateShopShippingZone);
router.delete("/shipping/zones/:key", isAuthenticatedFresh, isSeller, sellerCsrf, auditRoute("shop.shipping_zone_deleted", "shop"), rateLimit(sellerWriteOptions()), deleteShopShippingZone);
router.patch("/shipping/zones/:key/position", isAuthenticatedFresh, isSeller, sellerCsrf, auditRoute("shop.shipping_zone_moved", "shop"), rateLimit(sellerWriteOptions()), moveShopShippingZone);
router.patch("/shipping/zones/:key/rate", isAuthenticatedFresh, isSeller, sellerCsrf, auditRoute("shop.shipping_zone_rate", "shop"), rateLimit(sellerWriteOptions()), updateShopShippingZoneRate);
// The four public shop reads are the only routes on this mount that no session
// guard protects, and they are where the two CodeQL alerts sit
// (js/missing-rate-limiting on GET /get-seller/:id and GET /get-reviews/:id) plus
// the two that would otherwise carry the traffic: limiting two of four moves a
// crawler to the other two. Two shapes, because the reads have two callers
// (middleware/publicReadLimiter.ts): the profile read is issued by the storefront's
// own server for every shopper, so it is counted twice - once per shop, which is
// what its traffic is, and once per address as a backstop, because a per-shop key
// alone bounds nobody who invents shop segments. The three the shopper's browser
// issues are counted once, per client address. The rateLimit(...) call is written in
// each chain rather than held as a named instance because the scan does not credit a
// named reference - see the note at apps/admin-service/src/routes/admin.routes.ts:210-216.
router.get("/get-seller/:id", rateLimit(sellerShopBackstopOptions()), rateLimit(sellerShopReadOptions()), getSellerInfo);
router.get("/get-seller-products/:id", rateLimit(sellerPublicReadOptions()), getSellerProducts);
router.get("/get-seller-events/:id", rateLimit(sellerPublicReadOptions()), getSellerEvents);
router.get(
  "/seller-notifications",
  isAuthenticated,
  isSeller,
  rateLimit(sellerAccountReadOptions()),
  sellerNotifications,
);
router.get(
  "/get-seller-notifications",
  isAuthenticated,
  isSeller,
  rateLimit(sellerAccountReadOptions()),
  getSellerNotifications,
);
router.patch(
  "/notifications/mark-all-read",
  isAuthenticated,
  isSeller,
  sellerCsrf,
  rateLimit(sellerWriteOptions()),
  markAllSellerNotificationsAsRead,
);
// The two deletes carry an audit line and the two read markers above do not, and the difference
// is what the row is: a notification is the only record that the seller was told something. The
// chargeback-close notice is a notifications row and nothing else - there is no email anywhere in
// that path - and the withdrawal and refund notices are the same shape. Marking one read leaves
// the row, so the record survives; deleting one removes the only evidence that the seller was
// told their order closed without a refund, and the seller is the party with the most interest in
// removing it. The bulk delete records the action and not the count, because the count lives in
// the response the caller sees and in no column this middleware can read.
router.delete(
  "/notifications/bulk-delete-read",
  isAuthenticated,
  isSeller,
  sellerCsrf,
  auditRoute("seller.notification_delete_read", "notification"),
  rateLimit(sellerWriteOptions()),
  bulkDeleteReadNotifications,
);
router.patch(
  "/notifications/:notificationId/read",
  isAuthenticated,
  isSeller,
  sellerCsrf,
  rateLimit(sellerWriteOptions()),
  markSellerNotificationAsRead,
);
router.delete(
  "/notifications/:notificationId",
  isAuthenticated,
  isSeller,
  sellerCsrf,
  auditRoute("seller.notification_delete", "notification", { idParam: "notificationId" }),
  rateLimit(sellerWriteOptions()),
  deleteSellerNotification,
);
router.post("/create-event/:id", isAuthenticated, isSeller, sellerCsrf, auditRoute("event.create", "event", { bodyKey: "product" }), rateLimit(sellerWriteOptions()), createEvent);
router.put("/update-event/:id", isAuthenticated, isSeller, sellerCsrf, auditRoute("event.update", "event", { idParam: "id" }), rateLimit(sellerWriteOptions()), updateEvent);
router.delete("/remove-event/:id", isAuthenticated, isSeller, sellerCsrf, auditRoute("event.delete", "event", { idParam: "id" }), rateLimit(sellerWriteOptions()), removeEvent);
router.post("/follow-shop", isAuthenticated, hasUserAccount, userCsrf, rateLimit(sellerWriteOptions()), followShop);
router.post("/unfollow-shop", isAuthenticated, hasUserAccount, userCsrf, rateLimit(sellerWriteOptions()), unfollowShop);
router.get("/is-following/:id", isAuthenticated, hasUserAccount, rateLimit(sellerAccountReadOptions()), isFollowing);
router.post("/create-review", isAuthenticated, hasUserAccount, userCsrf, rateLimit(sellerWriteOptions()), createShopReview);
router.get("/get-reviews/:id", rateLimit(sellerPublicReadOptions()), getShopReviews);
router.delete("/delete-review", isAuthenticated, hasUserAccount, userCsrf, rateLimit(sellerWriteOptions()), deleteShopReview);
// A seller reports a review; an admin decides. Reporting never hides it. It carries an
// audit line because the report is the seller's own words about a buyer's review and an
// admin acts on it: "who asked for this review to be looked at, and when" is the first
// question a dispute about the decision asks, and the reviewReports row alone does not
// answer who on the seller side pressed it. The review is the target, named in the body -
// the response carries the report row instead, which is not what the admin screen filters by.
router.post("/report-review", isAuthenticated, isSeller, sellerCsrf, auditRoute("review.report", "review", { bodyField: "reviewId" }), rateLimit(sellerReportReviewOptions()), reportReview);
router.get("/get-user-review/:id", isAuthenticated, hasUserAccount, rateLimit(sellerAccountReadOptions()), getUserReview);
router.get("/analytics", isAuthenticated, isSeller, rateLimit(sellerAccountReadOptions()), getShopAnalytics);

router.get("/dashboard/revenue", isAuthenticated, isSeller, rateLimit(sellerAccountReadOptions()), getShopRevenue);
router.get("/dashboard/shop-stats", isAuthenticated, isSeller, rateLimit(sellerAccountReadOptions()), getShopStats);
router.get(
  "/dashboard/recent-orders",
  isAuthenticated,
  isSeller,
  rateLimit(sellerAccountReadOptions()),
  getShopRecentOrders,
);
router.get(
  "/dashboard/device-usage",
  isAuthenticated,
  isSeller,
  rateLimit(sellerAccountReadOptions()),
  getShopDeviceUsage,
);
router.get(
  "/dashboard/world-activity",
  isAuthenticated,
  isSeller,
  rateLimit(sellerAccountReadOptions()),
  getShopWorldActivity,
);
router.get(
  "/dashboard/visitor-analytics",
  isAuthenticated,
  isSeller,
  rateLimit(sellerAccountReadOptions()),
  getShopVisitorAnalytics,
);
router.get(
  "/dashboard/top-selling-products",
  isAuthenticated,
  isSeller,
  rateLimit(sellerAccountReadOptions()),
  getShopTopSellingProducts,
);

// The unique-visitor counter answers "how many buyers opened this shop", so it
// takes a buyer account: a seller counting visits to a rival's shop (or its own)
// is not a visit. The shopId stays in the body because the caller is browsing
// any shop, not one it owns.
router.post(
  "/track-visitor",
  isAuthenticated,
  hasUserAccount,
  userCsrf,
  rateLimit(sellerWriteOptions()),
  trackShopVisitor,
);

// Identity Verification Routes
//
// The three writes carry an audit line, and they are the ones on this mount where the
// absence of one is a real gap rather than noise: a document upload replaces the file a
// verification decision was made from, accepting the terms is the timestamp a contract
// dispute turns on, and submitting is the moment the seller's own claim enters the admin
// queue. The seller is the target of all three - the identity being verified is the row
// that changes - and the upload keeps `documentType`, the one fact the field names cannot
// carry (a row that says "a document was uploaded" does not say which one was replaced).
router.get(
  "/verification/status",
  isAuthenticated,
  isSeller,
  rateLimit(sellerAccountReadOptions()),
  getVerificationStatus,
);
router.post(
  "/verification/upload-document",
  isAuthenticatedFresh,
  isSeller,
  sellerCsrf,
  auditRoute("seller.verification_document", "seller", { enumFields: ["documentType"] }),
  rateLimit(sellerWriteOptions()),
  uploadVerificationDocument,
);
router.post(
  "/verification/accept-terms",
  isAuthenticatedFresh,
  isSeller,
  sellerCsrf,
  auditRoute("seller.verification_terms", "seller"),
  rateLimit(sellerWriteOptions()),
  acceptTerms,
);
router.post(
  "/verification/submit",
  isAuthenticatedFresh,
  isSeller,
  sellerCsrf,
  auditRoute("seller.verification_submit", "seller"),
  rateLimit(sellerWriteOptions()),
  submitVerification,
);
router.get(
  "/verification/download-contract",
  isAuthenticated,
  isSeller,
  rateLimit(sellerAccountReadOptions()),
  downloadContract,
);

export default router;
