import isAuthenticated from "@packages/middleware/isAuthenticated";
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
} from "../controllers/order";
import { hasUserAccount, isAdmin, isSeller } from "@packages/middleware/authorizeRoles";
import { couponRateLimiter } from '../middleware/rateLimiter';

const router: Router = express.Router();

router.post("/create-payment-intent", isAuthenticated, hasUserAccount, createPaymentIntent);
router.post("/create-payment-session", isAuthenticated, hasUserAccount, createPaymentSession);
router.get("/verify-payment-session", isAuthenticated, hasUserAccount, verifyingPaymentSession);
router.post("/confirm-cod-order", isAuthenticated, hasUserAccount, confirmCashOnDelivery);

router.get("/get-seller-orders", isAuthenticated, isSeller, getSellerOrders);
router.get("/get-order-details/:id", isAuthenticated, getOrderDetails);
router.get("/whatsapp-link/:orderId", isAuthenticated, getOrderWhatsAppLink);
router.put(
  "/update-status/:orderId",
  isAuthenticated,
  isSeller,
  updateDeliveryStatus
);
router.put("/verify-coupon", isAuthenticated, hasUserAccount, couponRateLimiter, verifyCouponCode);
router.put("/cancel-order/:orderId", isAuthenticated, hasUserAccount, cancelOrder);
router.post("/confirm-delivery/:orderId", isAuthenticated, hasUserAccount, confirmDeliveryReceived);
router.post("/dispute-delivery/:orderId", isAuthenticated, hasUserAccount, disputeDelivery);
router.post("/resolve-delivery-dispute/:orderId", isAuthenticated, isAdmin, resolveDeliveryDispute);
router.get("/get-user-orders", isAuthenticated, hasUserAccount, getUserOrders);
router.get("/get-recent-orders", isAuthenticated, isAdmin, getRecentOrders);
router.get ("/get-admin-orders",isAuthenticated,isAdmin,getAdminOrders)
router.get("/analytics/seller-abandonment", isAuthenticated, isSeller, getSellerAbandonmentAnalytics);
router.get("/analytics/admin-abandonment", isAuthenticated, isAdmin, getAdminAbandonmentAnalytics);
export default router;
