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

const router: Router = express.Router();

// debug endpoint removed in cleanup

router.delete("/delete", isAuthenticatedFresh, isSeller, auditRoute("shop.delete", "shop"), deleteShop);
router.put("/restore", isAuthenticatedFresh, isSeller, auditRoute("shop.restore", "shop"), restoreShop);
router.post("/upload-image", isAuthenticated, isSeller, uploadImage);
router.put("/update-image", isAuthenticatedFresh, isSeller, auditRoute("shop.image_update", "shop"), updateProfilePictures);
router.put("/edit-profile", isAuthenticatedFresh, isSeller, auditRoute("seller.profile_update", "seller"), editSellerProfile);
router.put("/update-shop-slug", isAuthenticatedFresh, isSeller, auditRoute("shop.slug_update", "shop"), updateShopSlug);
router.get("/get-seller/:id", getSellerInfo);
router.get("/get-seller-products/:id", getSellerProducts);
router.get("/get-seller-events/:id", getSellerEvents);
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
  markAllSellerNotificationsAsRead,
);
router.delete(
  "/notifications/bulk-delete-read",
  isAuthenticated,
  isSeller,
  bulkDeleteReadNotifications,
);
router.patch(
  "/notifications/:notificationId/read",
  isAuthenticated,
  isSeller,
  markSellerNotificationAsRead,
);
router.delete(
  "/notifications/:notificationId",
  isAuthenticated,
  isSeller,
  deleteSellerNotification,
);
router.post("/create-event/:id", isAuthenticated, isSeller, auditRoute("event.create", "event", { bodyKey: "product" }), createEvent);
router.put("/update-event/:id", isAuthenticated, isSeller, auditRoute("event.update", "event", { idParam: "id" }), updateEvent);
router.delete("/remove-event/:id", isAuthenticated, isSeller, auditRoute("event.delete", "event", { idParam: "id" }), removeEvent);
router.post("/follow-shop", isAuthenticated, hasUserAccount, followShop);
router.post("/unfollow-shop", isAuthenticated, hasUserAccount, unfollowShop);
router.get("/is-following/:id", isAuthenticated, hasUserAccount, isFollowing);
router.post("/create-review", isAuthenticated, hasUserAccount, createShopReview);
router.get("/get-reviews/:id", getShopReviews);
router.delete("/delete-review", isAuthenticated, hasUserAccount, deleteShopReview);
// A seller reports a review; an admin decides. Reporting never hides it.
router.post("/report-review", isAuthenticated, isSeller, reportReview);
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
  uploadVerificationDocument,
);
router.post(
  "/verification/accept-terms",
  isAuthenticatedFresh,
  isSeller,
  acceptTerms,
);
router.post(
  "/verification/submit",
  isAuthenticatedFresh,
  isSeller,
  submitVerification,
);
router.get(
  "/verification/download-contract",
  isAuthenticated,
  isSeller,
  downloadContract,
);

export default router;
