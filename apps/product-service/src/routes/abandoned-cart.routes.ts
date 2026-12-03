import { Router } from 'express';
import isAuthenticated from '@packages/middleware/isAuthenticated';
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

// Admin endpoints (protected)
router.get('/all', isAuthenticated, isAdmin, getAllAbandonedCarts);
router.get('/stats', isAuthenticated, isAdmin, getAbandonedCartStatsController);
router.post('/process', isAuthenticated, isAdmin, processAbandonedCartsController);
router.post('/test-email', isAuthenticated, isAdmin, sendTestAbandonedCartEmail);

// automated trigger (restrictive - used by cron jobs)
router.post('/trigger/:userId', isAuthenticated, isAdmin, triggerAbandonedCartEmailForUser);

// admin manual override 
router.post('/admin/force-trigger/:userId', isAuthenticated, isAdmin, adminForceAbandonedCartEmail);

router.post('/test-processing', isAuthenticated, isAdmin, testAbandonedCartProcessing);

// One-click unsubscribe from an email link (signed token, no login)
router.get('/unsubscribe-by-link', unsubscribeByLinkController);

// Logged in user, own account only
router.put('/opt-out', isAuthenticated, hasUserAccount, optOutOfCartEmailsController);
router.delete('/remove', isAuthenticated, hasUserAccount, removeAbandonedCartController);

export default router;
