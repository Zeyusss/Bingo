import express, { Router } from "express";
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
} from "../controllers/admin";
import isAuthenticated from "@packages/middleware/isAuthenticated";
import isAuthenticatedFresh from "@packages/middleware/isAuthenticatedFresh";
import { hasUserAccount, isAdmin } from "@packages/middleware/authorizeRoles";
import cronJobsRouter from "./cron-jobs.routes";

const router: Router = express.Router();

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
router.get("/chats/:conversationId/messages", isAuthenticated, isAdmin, getAdminChatMessages);
router.get("/audit-logs", isAuthenticated, isAdmin, getAuditLogs);
router.get("/reviews/hidden", isAuthenticated, isAdmin, getHiddenReviews);
router.post("/reviews/hide", isAuthenticatedFresh, isAdmin, hideReview);
router.post("/reviews/delete", isAuthenticatedFresh, isAdmin, deleteReviewAsAdmin);
router.get("/get-all-events", isAuthenticated, isAdmin, getAllEvents);
router.get("/get-all-admins", isAuthenticated, isAdmin, getAllAdmins);
router.post("/add-new-admin", isAuthenticatedFresh, isAdmin, addNewAdmin);
router.get("/get-all-users", isAuthenticated, isAdmin, getAllUsers);
router.get("/get-all-sellers", isAuthenticated, isAdmin, getAllSellers);
router.post("/sellers/:sellerId/block", isAuthenticatedFresh, isAdmin, blockSeller);
router.post(
  "/sellers/:sellerId/demote-to-user",
  isAuthenticatedFresh,
  isAdmin,
  demoteSellerToUser,
);
router.post(
  "/sellers/:sellerId/promote-to-admin",
  isAuthenticatedFresh,
  isAdmin,
  promoteSellerToAdmin,
);
router.delete("/sellers/:sellerId", isAuthenticatedFresh, isAdmin, deleteSeller);
router.put("/sellers/:sellerId", isAuthenticatedFresh, isAdmin, updateSeller);
router.patch(
  "/sellers/:sellerId/restore",
  isAuthenticatedFresh,
  isAdmin,
  restoreSeller,
);
// The customization list is admin data like every read above it; this route was
// the one registered without the guards its neighbours carry.
router.get("/get-all", isAuthenticated, isAdmin, getAllCustomizations);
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
  markAllNotificationsAsRead,
);
router.delete(
  "/notifications/delete-all-read",
  isAuthenticatedFresh,
  isAdmin,
  deleteAllReadAdminNotifications,
);
router.patch(
  "/notifications/:notificationId/read",
  isAuthenticatedFresh,
  isAdmin,
  markNotificationAsRead,
);
router.delete(
  "/notifications/:notificationId",
  isAuthenticatedFresh,
  isAdmin,
  deleteNotification,
);

// User Notification routes
router.get("/get-user-notifications", isAuthenticated, hasUserAccount, getUserNotifications);
router.patch(
  "/user-notifications/mark-all-read",
  isAuthenticatedFresh,
  hasUserAccount,
  markAllUserNotificationsAsRead,
);
router.delete(
  "/user-notifications/delete-all-read",
  isAuthenticatedFresh,
  hasUserAccount,
  deleteAllReadUserNotifications,
);
router.patch(
  "/user-notifications/:id/read",
  isAuthenticatedFresh,
  hasUserAccount,
  markUserNotificationAsRead,
);
router.delete(
  "/user-notifications/:id",
  isAuthenticatedFresh,
  hasUserAccount,
  deleteUserNotification,
);
router.post("/users/:userId/block", isAuthenticatedFresh, isAdmin, blockUser);
router.delete("/users/:userId", isAuthenticatedFresh, isAdmin, deleteUser);
router.put("/users/:userId", isAuthenticatedFresh, isAdmin, updateUser);
router.post(
  "/users/:userId/promote-to-seller",
  isAuthenticatedFresh,
  isAdmin,
  promoteUserToSeller,
);
router.patch("/users/:userId/restore", isAuthenticatedFresh, isAdmin, restoreUser);
router.get("/users/:userId/details", isAuthenticated, isAdmin, getUserDetails);
router.get(
  "/sellers/:sellerId/details",
  isAuthenticated,
  isAdmin,
  getSellerDetails,
);
router.get("/config", isAuthenticated, isAdmin, getConfig);
router.post("/config/category", isAuthenticatedFresh, isAdmin, addCategory);
router.post("/config/subcategory", isAuthenticatedFresh, isAdmin, addSubcategory);
router.delete(
  "/config/category/:name",
  isAuthenticatedFresh,
  isAdmin,
  deleteCategory,
);
router.delete(
  "/config/subcategory/:category/:name",
  isAuthenticatedFresh,
  isAdmin,
  deleteSubcategory,
);
router.put(
  "/config/categories/reorder",
  isAuthenticatedFresh,
  isAdmin,
  reorderCategories,
);
router.put(
  "/config/subcategories/reorder",
  isAuthenticatedFresh,
  isAdmin,
  reorderSubcategories,
);
router.put(
  "/config/subcategories/move",
  isAuthenticatedFresh,
  isAdmin,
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
  reviewVerification,
);

// Slider Management Routes
router.get("/sliders", isAuthenticated, isAdmin, getAllSliders);
router.post("/sliders", isAuthenticatedFresh, isAdmin, createSlider);
// "/sliders/reorder" has to be registered before "/sliders/:sliderId", or the
// parameter route takes "reorder" as a slider id and answers 400.
router.put("/sliders/reorder", isAuthenticatedFresh, isAdmin, reorderSliders);
router.put("/sliders/:sliderId", isAuthenticatedFresh, isAdmin, updateSlider);
router.delete("/sliders/:sliderId", isAuthenticatedFresh, isAdmin, deleteSlider);
router.post(
  "/sliders/upload-image",
  isAuthenticatedFresh,
  isAdmin,
  uploadSliderImage,
);

// Cron Jobs Management Routes
router.use("/cron-jobs", cronJobsRouter);

export default router;
