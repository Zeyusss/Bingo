import { Request, Response } from 'express';
import prisma from '@packages/libs/prisma';
import { orderedImages } from "@packages/libs/mongo/images-order";
import { pathParam } from "@packages/middleware/params";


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
            images: orderedImages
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

// What to tell the caller when a quantity is refused. A whole number above the
// cap used to be reported as "must be a whole number", which it is.
export const quantityProblem = (raw: unknown, max = 1000): string | null => {
  const n = parseQuantity(raw, max);
  if (n !== null) {
    return n < 1 ? 'Quantity must be a whole number of 1 or more. To take an item out of the cart, remove it instead.' : null;
  }
  const asNumber = typeof raw === 'number' || (typeof raw === 'string' && raw.trim() !== '') ? Number(raw) : NaN;
  if (Number.isInteger(asNumber) && Math.abs(asNumber) > max) {
    return `Quantity cannot be more than ${max}`;
  }
  return 'Quantity must be a whole number of 1 or more';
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
        message: quantityProblem(req.body.quantity === undefined ? 1 : req.body.quantity)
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


    // Two adds can arrive together: a double-click on Add to cart, or the same
    // product in two tabs. A read-then-write loses one of them, and two creates
    // on a product that is not in the cart yet collide on the unique
    // (userId, productId) and 500. So the add is one conditional increment, and
    // a create that loses the race falls back to it.
    const cartInclude = {
      product: {
        include: {
          Shop: true,
          images: orderedImages
        }
      }
    } as const;

    const bumpExistingLine = () =>
      prisma.cart_items.updateMany({
        where: {
          userId,
          productId,
          quantity: { lte: product.stock - quantity }
        },
        data: { quantity: { increment: quantity } }
      });

    const findLine = () =>
      prisma.cart_items.findUnique({
        where: { userId_productId: { userId, productId } },
        include: cartInclude
      });

    const tooMany = () =>
      res.status(400).json({
        success: false,
        message: `Only ${product.stock} items available in stock`
      });

    let added = false;
    let cartItem = null;

    const bumped = await bumpExistingLine();
    if (bumped.count > 0) {
      cartItem = await findLine();
    } else {
      const existingLine = await prisma.cart_items.findUnique({
        where: { userId_productId: { userId, productId } },
        select: { id: true }
      });

      if (existingLine) {
        // The line exists, so the guarded increment failed on the stock cap.
        return tooMany();
      }

      if (quantity > product.stock) {
        return tooMany();
      }

      try {
        cartItem = await prisma.cart_items.create({
          data: { userId, productId, quantity },
          include: cartInclude
        });
        added = true;
      } catch (error: any) {
        // Another request created the line first. Its increment is the one to
        // keep, so this one joins it instead of failing.
        if (error?.code !== "P2002") throw error;
        const retried = await bumpExistingLine();
        if (retried.count === 0) {
          return tooMany();
        }
        cartItem = await findLine();
      }
    }

    return res.json({
      success: true,
      message: added ? 'Item added to cart successfully' : 'Cart updated successfully',
      cartItem
    });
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
    if (quantity === null || quantity < 1) {
      return res.status(400).json({
        success: false,
        message: quantityProblem(req.body.quantity)
      });
    }
    if (typeof productId !== 'string' || !/^[0-9a-fA-F]{24}$/.test(productId)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid productId format'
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

    await prisma.cart_items.updateMany({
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
    const productId = pathParam(req, "productId");
    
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
