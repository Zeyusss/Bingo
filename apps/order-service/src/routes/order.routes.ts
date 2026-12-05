import isAuthenticated from "@packages/middleware/isAuthenticated";
import isAuthenticatedFresh from "@packages/middleware/isAuthenticatedFresh";
import express, { Router } from "express";
import {
  createPaymentIntent,
  createPaymentSession,
  verifyingPaymentSession,
  getSellerOrders,
  getOrderDetails,
  updateDeliveryStatus,
  confirmDeliveryReceived,
  disputeDelivery,
  verifyCouponCode,
  getUserOrders,
  getRecentOrders,
  getAdminOrders,
  getSellerAbandonmentAnalytics,
  getAdminAbandonmentAnalytics,
  cancelOrder,
  confirmCashOnDelivery,
  getOrderWhatsAppLink,
  resolveDeliveryDispute,
  resendOrderConfirmation,
  createHelpRequest,
  getHelpRequest,
  openCase,
  listCases,
  getCase,
  requestSellerAnswer,
  decide,
  reopenCase,
  settleRefund,
} from "../controllers/order";
import { hasUserAccount, isAdmin, isSeller } from "@packages/middleware/authorizeRoles";
import { couponRateLimiter } from '../middleware/rateLimiter';

const router: Router = express.Router();

// Help requests and cases. A buyer asks, waits out the seller's window, then
// opens a case; only an admin decides one.
router.post("/help-request", isAuthenticated, hasUserAccount, createHelpRequest);
router.get("/help-request/:orderId", isAuthenticated, hasUserAccount, getHelpRequest);
router.post("/cases", isAuthenticated, hasUserAccount, openCase);
router.get("/cases", isAuthenticated, isAdmin, listCases);
router.get("/cases/:orderId", isAuthenticated, getCase);
router.post("/cases/:id/admin-request", isAuthenticated, isAdmin, requestSellerAnswer);
router.post("/cases/:id/decision", isAuthenticated, isAdmin, decide);
router.post("/cases/:id/reopen", isAuthenticated, isAdmin, reopenCase);
// A cash payout is confirmed by a person, and that is what writes its ledger row.
router.post("/cases/:id/settle-refund", isAuthenticated, isAdmin, settleRefund);

router.post("/create-payment-intent", isAuthenticatedFresh, hasUserAccount, createPaymentIntent);
router.post("/create-payment-session", isAuthenticatedFresh, hasUserAccount, createPaymentSession);
router.get("/verify-payment-session", isAuthenticated, hasUserAccount, verifyingPaymentSession);
router.post("/confirm-cod-order", isAuthenticatedFresh, hasUserAccount, confirmCashOnDelivery);

router.get("/get-seller-orders", isAuthenticated, isSeller, getSellerOrders);
router.get("/get-order-details/:id", isAuthenticated, getOrderDetails);
router.get("/whatsapp-link/:orderId", isAuthenticated, getOrderWhatsAppLink);
router.put(
  "/update-status/:orderId",
  isAuthenticated,
  isSeller,
  updateDeliveryStatus
);
// Admins move any shop's order. The seller route above refuses them ("You are
// not a seller"), which left the admin order screen with no working control.
router.put(
  "/admin-update-status/:orderId",
  isAuthenticated,
  isAdmin,
  updateDeliveryStatus
);
router.put("/verify-coupon", isAuthenticatedFresh, hasUserAccount, couponRateLimiter, verifyCouponCode);
router.put("/cancel-order/:orderId", isAuthenticatedFresh, hasUserAccount, cancelOrder);
router.post("/confirm-delivery/:orderId", isAuthenticatedFresh, hasUserAccount, confirmDeliveryReceived);
router.post("/dispute-delivery/:orderId", isAuthenticatedFresh, hasUserAccount, disputeDelivery);
router.post("/resolve-delivery-dispute/:orderId", isAuthenticatedFresh, isAdmin, resolveDeliveryDispute);
// The control the give-up notification tells an admin to use.
router.post("/admin-resend-confirmation/:orderId", isAuthenticatedFresh, isAdmin, resendOrderConfirmation);
router.get("/get-user-orders", isAuthenticated, hasUserAccount, getUserOrders);
router.get("/get-recent-orders", isAuthenticated, isAdmin, getRecentOrders);
router.get ("/get-admin-orders",isAuthenticated,isAdmin,getAdminOrders)
router.get("/analytics/seller-abandonment", isAuthenticated, isSeller, getSellerAbandonmentAnalytics);
router.get("/analytics/admin-abandonment", isAuthenticated, isAdmin, getAdminAbandonmentAnalytics);
export default router;
