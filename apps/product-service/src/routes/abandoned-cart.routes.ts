import { requireCsrf } from "@packages/middleware/csrf";
import { Router } from 'express';
import isAuthenticated from '@packages/middleware/isAuthenticated';
import isAuthenticatedFresh from '@packages/middleware/isAuthenticatedFresh';
import { hasUserAccount, isAdmin } from "@packages/middleware/authorizeRoles";
import {
  trackAbandonedCartController,
  getAllAbandonedCarts,
  processAbandonedCartsController,
  getAbandonedCartStatsController,
  sendTestAbandonedCartEmail,
  triggerAbandonedCartEmailForUser,
  adminForceAbandonedCartEmail,
  testAbandonedCartProcessing,
  optOutOfCartEmailsController,
  unsubscribeByLinkController,
  removeAbandonedCartController
} from '../controllers/abandoned-cart';

const router = Router();

// Row 485: the repo's double-submit check, scoped to the role each route
// already guards (packages/middleware/csrf.ts, the same wrappers admin-service,
// blog-service and seller-service build). The names are the ones
// scripts/check-route-guards.js reads, so a write added without one fails there
// instead of shipping the gap.
const userCsrf = requireCsrf(["user"]);
const adminCsrf = requireCsrf(["admin"]);

// Tracks the logged in user's cart (used by the storefront)
router.post('/track', isAuthenticated, hasUserAccount, userCsrf, trackAbandonedCartController);

// Admin endpoints (protected). Every one of these sends mail to a buyer, so each
// is an admin write and takes a fresh session, like the other admin actions.
router.get('/all', isAuthenticated, isAdmin, getAllAbandonedCarts);
router.get('/stats', isAuthenticated, isAdmin, getAbandonedCartStatsController);
router.post('/process', isAuthenticatedFresh, isAdmin, adminCsrf, processAbandonedCartsController);
router.post('/test-email', isAuthenticatedFresh, isAdmin, adminCsrf, sendTestAbandonedCartEmail);

// automated trigger (restrictive - used by cron jobs)
router.post('/trigger/:userId', isAuthenticatedFresh, isAdmin, adminCsrf, triggerAbandonedCartEmailForUser);

// admin manual override 
router.post('/admin/force-trigger/:userId', isAuthenticatedFresh, isAdmin, adminCsrf, adminForceAbandonedCartEmail);

router.post('/test-processing', isAuthenticatedFresh, isAdmin, adminCsrf, testAbandonedCartProcessing);

// One-click unsubscribe from an email link (signed token, no login)
router.get('/unsubscribe-by-link', unsubscribeByLinkController);

// Logged in user, own account only
router.put('/opt-out', isAuthenticated, hasUserAccount, userCsrf, optOutOfCartEmailsController);
router.delete('/remove', isAuthenticated, hasUserAccount, userCsrf, removeAbandonedCartController);

export default router;
