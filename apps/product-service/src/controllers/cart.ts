import { Request, Response } from 'express';
import prisma from '@packages/libs/prisma';


export const getCartItems = async (req: Request, res: Response) => {
  try {
    const userId = (req as any).user?.id;
    
    if (!userId) {
      return res.status(401).json({
        success: false,
        message: 'User not authenticated'
      });
    }

    const cartItems = await prisma.cart_items.findMany({
      where: { userId },
      include: {
        product: {
          include: {
            Shop: true,
            images: true
          }
        }
      },
      orderBy: { createdAt: 'desc' }
    });

    // A deleted or deactivated product leaves the cart response: showing it
    // would let the buyer check out something the seller no longer sells.
    // Only a deleted product's row is dropped, though - a product the seller
    // merely deactivated may come back, and the buyer's cart entry with it.
    // A product can also be gone entirely: the cleanup cron hard-deletes
    // soft-deleted products nobody ordered, and a cart row can outlive it.
    // Reading product.isDeleted straight off a null is what turned that into
    // a 500 for the whole cart page.
    const deletedIds = cartItems
      .filter(item => !item.product || item.product.isDeleted)
      .map(item => item.id);
    if (deletedIds.length > 0) {
      await prisma.cart_items.deleteMany({ where: { id: { in: deletedIds } } });
    }
    const liveItems = cartItems.filter(
      item => item.product && !item.product.isDeleted && item.product.status === 'Active'
    );

    const transformedItems = liveItems.map(item => ({
      id: item.product.id,
      title: item.product.title,
      price: item.product.sale_price || item.product.regular_price,
      regular_price: item.product.regular_price,
      sale_price: item.product.sale_price,
      image: item.product.images[0]?.url || '',
      quantity: item.quantity,
      shopId: item.product.shopId,
      stock: item.product.stock,
      slug: item.product.slug,
      cartItemId: item.id,
      createdAt: item.createdAt
    }));

    return res.json({
      success: true,
      cart: transformedItems
    });
  } catch (error: any) {
    console.error('Error fetching cart items:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error'
    });
  }
};

// A quantity is a whole number. "1" counts, "abc", 1.5, null and huge values do not.
// (A string used to be glued onto the old quantity, "1" + "1" = "11".)
export const parseQuantity = (value: unknown, max = 1000): number | null => {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  const n = Number(value);
  return Number.isInteger(n) && Math.abs(n) <= max ? n : null;
};

// Add item to cart
export const addToCart = async (req: Request, res: Response) => {
  try {
    const userId = (req as any).user?.id;
    const { productId } = req.body;
    const quantity = parseQuantity(req.body.quantity === undefined ? 1 : req.body.quantity);
    
    if (!userId) {
      return res.status(401).json({
        success: false,
        message: 'User not authenticated'
      });
    }

    if (!productId) {
      return res.status(400).json({
        success: false,
        message: 'Product ID is required'
      });
    }
    if (typeof productId !== 'string' || !/^[0-9a-fA-F]{24}$/.test(productId)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid productId format'
      });
    }
    if (quantity === null || quantity < 1) {
      return res.status(400).json({
        success: false,
        message: 'Quantity must be a whole number of 1 or more'
      });
    }


    const product = await prisma.products.findUnique({
      where: { id: productId }
    });

    if (!product || product.isDeleted === true || product.status !== 'Active') {
      return res.status(404).json({
        success: false,
        message: 'Product not found'
      });
    }

    if (product.stock <= 0) {
      return res.status(400).json({
        success: false,
        message: 'Product is out of stock'
      });
    }


    const existingCartItem = await prisma.cart_items.findUnique({
      where: {
        userId_productId: {
          userId,
          productId
        }
      }
    });

    if (existingCartItem) {

      const newQuantity = existingCartItem.quantity + quantity;
      
      if (newQuantity > product.stock) {
        return res.status(400).json({
          success: false,
          message: `Only ${product.stock} items available in stock`
        });
      }

      const updatedItem = await prisma.cart_items.update({
        where: { id: existingCartItem.id },
        data: { quantity: newQuantity },
        include: {
          product: {
            include: {
              Shop: true,
              images: true
            }
          }
        }
      });

      return res.json({
        success: true,
        message: 'Cart updated successfully',
        cartItem: updatedItem
      });
    } else {

      if (quantity > product.stock) {
        return res.status(400).json({
          success: false,
          message: `Only ${product.stock} items available in stock`
        });
      }

      const newCartItem = await prisma.cart_items.create({
        data: {
          userId,
          productId,
          quantity
        },
        include: {
          product: {
            include: {
              Shop: true,
              images: true
            }
          }
        }
      });

      return res.json({
        success: true,
        message: 'Item added to cart successfully',
        cartItem: newCartItem
      });
    }
  } catch (error: any) {
    console.error('Error adding to cart:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error'
    });
  }
};

// Update cart item quantity
export const updateCartItemQuantity = async (req: Request, res: Response) => {
  try {
    const userId = (req as any).user?.id;
    const { productId } = req.body;
    const quantity = parseQuantity(req.body.quantity);
    
    if (!userId) {
      return res.status(401).json({
        success: false,
        message: 'User not authenticated'
      });
    }

    if (!productId || req.body.quantity === undefined) {
      return res.status(400).json({
        success: false,
        message: 'Product ID and quantity are required'
      });
    }
    if (quantity === null) {
      return res.status(400).json({
        success: false,
        message: 'Quantity must be a whole number'
      });
    }
    if (typeof productId !== 'string' || !/^[0-9a-fA-F]{24}$/.test(productId)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid productId format'
      });
    }

    if (quantity <= 0) {

      await prisma.cart_items.deleteMany({
        where: {
          userId,
          productId
        }
      });

      return res.json({
        success: true,
        message: 'Item removed from cart'
      });
    }

 
    const product = await prisma.products.findUnique({
      where: { id: productId }
    });

    if (!product) {
      return res.status(404).json({
        success: false,
        message: 'Product not found'
      });
    }

    if (quantity > product.stock) {
      return res.status(400).json({
        success: false,
        message: `Only ${product.stock} items available in stock`
      });
    }

    const updatedItem = await prisma.cart_items.updateMany({
      where: {
        userId,
        productId
      },
      data: { quantity }
    });

    return res.json({
      success: true,
      message: 'Cart item updated successfully'
    });
  } catch (error: any) {
    console.error('Error updating cart item:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error'
    });
  }
};

// Remove item from cart
export const removeFromCart = async (req: Request, res: Response) => {
  try {
    const userId = (req as any).user?.id;
    const { productId } = req.params;
    
    if (!userId) {
      return res.status(401).json({
        success: false,
        message: 'User not authenticated'
      });
    }

    if (!/^[0-9a-fA-F]{24}$/.test(productId)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid productId format'
      });
    }

    await prisma.cart_items.deleteMany({
      where: {
        userId,
        productId
      }
    });

    return res.json({
      success: true,
      message: 'Item removed from cart successfully'
    });
  } catch (error: any) {
    console.error('Error removing from cart:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error'
    });
  }
};

// Clear entire cart
export const clearCart = async (req: Request, res: Response) => {
  try {
    const userId = (req as any).user?.id;
    
    if (!userId) {
      return res.status(401).json({
        success: false,
        message: 'User not authenticated'
      });
    }

    await prisma.cart_items.deleteMany({
      where: { userId }
    });

    return res.json({
      success: true,
      message: 'Cart cleared successfully'
    });
  } catch (error: any) {
    console.error('Error clearing cart:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error'
    });
  }
};
