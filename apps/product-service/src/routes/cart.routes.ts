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

const router = Router();


router.use(isAuthenticated, hasUserAccount);


router.get('/', getCartItems);

router.post('/add', addToCart);

router.put('/update', updateCartItemQuantity);


router.delete('/remove/:productId', removeFromCart);


router.delete('/clear', clearCart);

export default router;
