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
} from "../controllers/seller";
import isAuthenticated from "@packages/middleware/isAuthenticated";
import isAuthenticatedFresh from "@packages/middleware/isAuthenticatedFresh";
import { hasUserAccount, isSeller } from "@packages/middleware/authorizeRoles";

import { auditRoute } from "@packages/libs/audit/audit-log";
import { requireCsrf } from "@packages/middleware/csrf";
import { rateLimit } from "express-rate-limit";
import { sellerPublicReadOptions, sellerShopBackstopOptions, sellerShopReadOptions } from "../middleware/publicReadLimiter";
import { sellerShopWriteOptions, sellerWriteOptions } from "../middleware/sellerWriteLimiter";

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

router.delete("/delete", isAuthenticatedFresh, isSeller, sellerCsrf, rateLimit(sellerWriteOptions("Too many shop changes. Please wait a minute and try again.")), auditRoute("shop.delete", "shop"), deleteShop);
router.put("/restore", isAuthenticatedFresh, isSeller, sellerCsrf, rateLimit(sellerWriteOptions("Too many shop changes. Please wait a minute and try again.")), auditRoute("shop.restore", "shop"), restoreShop);
router.post("/upload-image", isAuthenticated, isSeller, sellerCsrf, rateLimit(sellerWriteOptions("Too many image uploads. Please wait a minute and try again.")), uploadImage);
router.put("/update-image", isAuthenticatedFresh, isSeller, sellerCsrf, rateLimit(sellerWriteOptions("Too many image uploads. Please wait a minute and try again.")), auditRoute("shop.image_update", "shop"), updateProfilePictures);
router.put("/edit-profile", isAuthenticatedFresh, isSeller, sellerCsrf, rateLimit(sellerWriteOptions("Too many profile updates. Please wait a minute and try again.")), auditRoute("seller.profile_update", "seller"), editSellerProfile);
router.put("/update-shop-slug", isAuthenticatedFresh, isSeller, sellerCsrf, rateLimit(sellerWriteOptions("Too many shop address changes. Please wait a minute and try again.")), auditRoute("shop.slug_update", "shop"), updateShopSlug);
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
  sellerNotifications,
);
router.get(
  "/get-seller-notifications",
  isAuthenticated,
  isSeller,
  getSellerNotifications,
);
router.patch(
  "/notifications/mark-all-read",
  isAuthenticated,
  isSeller,
  sellerCsrf,
  rateLimit(sellerWriteOptions("Too many notification changes. Please wait a minute and try again.")),
  markAllSellerNotificationsAsRead,
);
router.delete(
  "/notifications/bulk-delete-read",
  isAuthenticated,
  isSeller,
  sellerCsrf,
  rateLimit(sellerWriteOptions("Too many notification changes. Please wait a minute and try again.")),
  bulkDeleteReadNotifications,
);
router.patch(
  "/notifications/:notificationId/read",
  isAuthenticated,
  isSeller,
  sellerCsrf,
  rateLimit(sellerWriteOptions("Too many notification changes. Please wait a minute and try again.")),
  markSellerNotificationAsRead,
);
router.delete(
  "/notifications/:notificationId",
  isAuthenticated,
  isSeller,
  sellerCsrf,
  rateLimit(sellerWriteOptions("Too many notification changes. Please wait a minute and try again.")),
  deleteSellerNotification,
);
router.post("/create-event/:id", isAuthenticated, isSeller, sellerCsrf, rateLimit(sellerWriteOptions("Too many event changes. Please wait a minute and try again.")), auditRoute("event.create", "event", { bodyKey: "product" }), createEvent);
router.put("/update-event/:id", isAuthenticated, isSeller, sellerCsrf, rateLimit(sellerWriteOptions("Too many event changes. Please wait a minute and try again.")), auditRoute("event.update", "event", { idParam: "id" }), updateEvent);
router.delete("/remove-event/:id", isAuthenticated, isSeller, sellerCsrf, rateLimit(sellerWriteOptions("Too many event changes. Please wait a minute and try again.")), auditRoute("event.delete", "event", { idParam: "id" }), removeEvent);
router.post("/follow-shop", isAuthenticated, hasUserAccount, userCsrf, rateLimit(sellerWriteOptions("Too many follow changes. Please wait a minute and try again.")), rateLimit(sellerShopWriteOptions("Too many follow changes. Please wait a minute and try again.")), followShop);
router.post("/unfollow-shop", isAuthenticated, hasUserAccount, userCsrf, rateLimit(sellerWriteOptions("Too many follow changes. Please wait a minute and try again.")), rateLimit(sellerShopWriteOptions("Too many follow changes. Please wait a minute and try again.")), unfollowShop);
router.get("/is-following/:id", isAuthenticated, hasUserAccount, isFollowing);
router.post("/create-review", isAuthenticated, hasUserAccount, userCsrf, rateLimit(sellerWriteOptions("Too many review changes. Please wait a minute and try again.")), rateLimit(sellerShopWriteOptions("Too many review changes. Please wait a minute and try again.")), createShopReview);
router.get("/get-reviews/:id", rateLimit(sellerPublicReadOptions()), getShopReviews);
router.delete("/delete-review", isAuthenticated, hasUserAccount, userCsrf, rateLimit(sellerWriteOptions("Too many review changes. Please wait a minute and try again.")), deleteShopReview);
// A seller reports a review; an admin decides. Reporting never hides it.
router.post("/report-review", isAuthenticated, isSeller, sellerCsrf, rateLimit(sellerWriteOptions("Too many review changes. Please wait a minute and try again.")), reportReview);
router.get("/get-user-review/:id", isAuthenticated, hasUserAccount, getUserReview);
router.get("/analytics", isAuthenticated, isSeller, getShopAnalytics);

router.get("/dashboard/revenue", isAuthenticated, isSeller, getShopRevenue);
router.get("/dashboard/shop-stats", isAuthenticated, isSeller, getShopStats);
router.get(
  "/dashboard/recent-orders",
  isAuthenticated,
  isSeller,
  getShopRecentOrders,
);
router.get(
  "/dashboard/device-usage",
  isAuthenticated,
  isSeller,
  getShopDeviceUsage,
);
router.get(
  "/dashboard/world-activity",
  isAuthenticated,
  isSeller,
  getShopWorldActivity,
);
router.get(
  "/dashboard/visitor-analytics",
  isAuthenticated,
  isSeller,
  getShopVisitorAnalytics,
);
router.get(
  "/dashboard/top-selling-products",
  isAuthenticated,
  isSeller,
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
  rateLimit(sellerWriteOptions("Too many visit records. Please wait a minute and try again.")),
  rateLimit(sellerShopWriteOptions("Too many visit records. Please wait a minute and try again.")),
  trackShopVisitor,
);

// Identity Verification Routes
router.get(
  "/verification/status",
  isAuthenticated,
  isSeller,
  getVerificationStatus,
);
router.post(
  "/verification/upload-document",
  isAuthenticatedFresh,
  isSeller,
  sellerCsrf,
  rateLimit(sellerWriteOptions("Too many verification changes. Please wait a minute and try again.")),
  uploadVerificationDocument,
);
router.post(
  "/verification/accept-terms",
  isAuthenticatedFresh,
  isSeller,
  sellerCsrf,
  rateLimit(sellerWriteOptions("Too many verification changes. Please wait a minute and try again.")),
  acceptTerms,
);
router.post(
  "/verification/submit",
  isAuthenticatedFresh,
  isSeller,
  sellerCsrf,
  rateLimit(sellerWriteOptions("Too many verification changes. Please wait a minute and try again.")),
  submitVerification,
);
router.get(
  "/verification/download-contract",
  isAuthenticated,
  isSeller,
  downloadContract,
);

export default router;
