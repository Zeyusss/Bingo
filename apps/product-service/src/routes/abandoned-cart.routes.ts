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

// Tracks the logged in user's cart (used by the storefront)
router.post('/track', isAuthenticated, hasUserAccount, trackAbandonedCartController);

// Admin endpoints (protected). Every one of these sends mail to a buyer, so each
// is an admin write and takes a fresh session, like the other admin actions.
router.get('/all', isAuthenticated, isAdmin, getAllAbandonedCarts);
router.get('/stats', isAuthenticated, isAdmin, getAbandonedCartStatsController);
router.post('/process', isAuthenticatedFresh, isAdmin, processAbandonedCartsController);
router.post('/test-email', isAuthenticatedFresh, isAdmin, sendTestAbandonedCartEmail);

// automated trigger (restrictive - used by cron jobs)
router.post('/trigger/:userId', isAuthenticatedFresh, isAdmin, triggerAbandonedCartEmailForUser);

// admin manual override 
router.post('/admin/force-trigger/:userId', isAuthenticatedFresh, isAdmin, adminForceAbandonedCartEmail);

router.post('/test-processing', isAuthenticatedFresh, isAdmin, testAbandonedCartProcessing);

// One-click unsubscribe from an email link (signed token, no login)
router.get('/unsubscribe-by-link', unsubscribeByLinkController);

// Logged in user, own account only
router.put('/opt-out', isAuthenticated, hasUserAccount, optOutOfCartEmailsController);
router.delete('/remove', isAuthenticated, hasUserAccount, removeAbandonedCartController);

export default router;
