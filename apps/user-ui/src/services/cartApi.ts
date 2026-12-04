import axios from '../utils/axiosInstance';

// Keep the HTTP status with the error. Callers have to tell a rejected request
// (4xx: the server said no) from an unreachable one (no status, or 5xx).
const cartError = (error: any, fallback: string): Error => {
  const wrapped = new Error(error?.response?.data?.message || fallback) as Error & {
    status?: number;
    code?: string;
  };
  wrapped.status = error?.response?.status;
  wrapped.code = error?.response?.data?.code;
  return wrapped;
};

export interface CartItem {
  id: string;
  title: string;
  price: number;
  regular_price: number;
  sale_price?: number;
  image: string;
  quantity: number;
  shopId: string;
  stock: number;
  slug: string;
  cartItemId: string;
  /** With id, names the line: one product can be several lines. "" means no options. */
  variantKey: string;
  selectedOptions: { color?: string; size?: string };
  createdAt: string;
}

export interface CartResponse {
  success: boolean;
  cart: CartItem[];
  message?: string;
}

export interface CartActionResponse {
  success: boolean;
  message: string;
  cartItem?: any;
}


export const getCartItems = async (): Promise<CartResponse> => {
  try {
    const response = await axios.get('/product/api/cart');
    return response.data;
  } catch (error: any) {
    console.error('Error fetching cart items:', error);
    throw cartError(error, 'Failed to fetch cart items');
  }
};


export const addToCart = async (
  productId: string,
  quantity = 1,
  selectedOptions?: { color?: string | null; size?: string | null },
): Promise<CartActionResponse> => {
  try {
    const response = await axios.post('/product/api/cart/add', {
      productId,
      quantity,
      selectedOptions
    });
    return response.data;
  } catch (error: any) {
    console.error('Error adding to cart:', error);
    throw cartError(error, 'Failed to add item to cart');
  }
};


export const updateCartItemQuantity = async (
  productId: string,
  quantity: number,
  variantKey = '',
): Promise<CartActionResponse> => {
  try {
    const response = await axios.put('/product/api/cart/update', {
      productId,
      quantity,
      variantKey
    });
    return response.data;
  } catch (error: any) {
    console.error('Error updating cart item:', error);
    throw cartError(error, 'Failed to update cart item');
  }
};


// With a variantKey, that one line goes. Without, every line of the product.
export const removeFromCart = async (productId: string, variantKey?: string): Promise<CartActionResponse> => {
  try {
    const response = await axios.delete(`/product/api/cart/remove/${productId}`, {
      params: variantKey === undefined ? undefined : { variantKey }
    });
    return response.data;
  } catch (error: any) {
    console.error('Error removing from cart:', error);
    throw cartError(error, 'Failed to remove item from cart');
  }
};


export const clearCart = async (): Promise<CartActionResponse> => {
  try {
    const response = await axios.delete('/product/api/cart/clear');
    return response.data;
  } catch (error: any) {
    console.error('Error clearing cart:', error);
    throw cartError(error, 'Failed to clear cart');
  }
};
