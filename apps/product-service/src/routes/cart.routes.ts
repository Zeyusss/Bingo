import { Router } from 'express';
import {
  getCartItems,
  addToCart,
  updateCartItemQuantity,
  removeFromCart,
  clearCart
} from '../controllers/cart';
import isAuthenticated from '@packages/middleware/isAuthenticated';
import { hasUserAccount } from '@packages/middleware/authorizeRoles';
import { requireCsrf } from "@packages/middleware/csrf";

const router = Router();


router.use(isAuthenticated, hasUserAccount);

// Row 485: the repo's double-submit check on every write on this mount. The
// actor is a buyer - the router-level guard already says so - so it is userCsrf.
const userCsrf = requireCsrf(["user"]);


router.get('/', getCartItems);

router.post('/add', userCsrf, addToCart);

router.put('/update', userCsrf, updateCartItemQuantity);


router.delete('/remove/:productId', userCsrf, removeFromCart);


router.delete('/clear', userCsrf, clearCart);

export default router;
