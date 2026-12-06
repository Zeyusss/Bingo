import { Router } from 'express';
import {
  getWishlistItems,
  addToWishlist,
  removeFromWishlist,
  clearWishlist,
  isInWishlist
} from '../controllers/wishlist';
import isAuthenticated from '@packages/middleware/isAuthenticated';
import { hasUserAccount } from '@packages/middleware/authorizeRoles';
import { requireCsrf } from "@packages/middleware/csrf";

const router = Router();

router.use(isAuthenticated, hasUserAccount);

// Row 485: the repo's double-submit check on every write on this mount. The
// actor is a buyer - the router-level guard already says so - so it is userCsrf.
const userCsrf = requireCsrf(["user"]);

router.get('/', getWishlistItems);


router.post('/add', userCsrf, addToWishlist);


router.delete('/remove/:productId', userCsrf, removeFromWishlist);


router.delete('/clear', userCsrf, clearWishlist);


router.get('/check/:productId', isInWishlist);

export default router;
