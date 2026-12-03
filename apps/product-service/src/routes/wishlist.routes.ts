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

const router = Router();

router.use(isAuthenticated, hasUserAccount);

router.get('/', getWishlistItems);


router.post('/add', addToWishlist);


router.delete('/remove/:productId', removeFromWishlist);


router.delete('/clear', clearWishlist);


router.get('/check/:productId', isInWishlist);

export default router;
