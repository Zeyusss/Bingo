import { Request, Response } from 'express';
import prisma from '@packages/libs/prisma';
import { orderedImages } from "@packages/libs/mongo/images-order";
import { pathParam } from "@packages/middleware/params";
import { createLogger } from '@packages/libs/logs/structured-logger';
import { parseLineKey, resolveVariant } from "../utils/variant-key";
import { pruneDeadCartLines } from "../utils/cart-prune";

const logger = createLogger('product-service');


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
    // Only a deleted product's row is left out of the response, though - a
    // product the seller merely deactivated may come back, and the buyer's cart
    // entry with it.
    // A product can also be gone entirely: the cleanup cron hard-deletes
    // soft-deleted products nobody ordered, and a cart row can outlive it.
    // Reading product.isDeleted straight off a null is what turned that into
    // a 500 for the whole cart page.
    //
    // This handler used to delete those rows here, which made a GET change
    // state - the one case neither SameSite=Lax nor the gateway's Origin check
    // covers, since both only stop cross-site POSTs. The delete now happens on
    // the write paths (pruneDeadCartLines, below) and in the weekly cart sweep,
    // so a read only ever reads. Leaving an orphaned line in place until the
    // next write is safe because the response never shows it.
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
      // One product can be several lines, one per variant. The pair
      // (id, variantKey) names a line; id alone does not.
      variantKey: item.variantKey,
      selectedOptions: item.selectedOptions ?? {},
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

    const variant = resolveVariant(product, req.body.selectedOptions);
    if (!variant.ok) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_OPTIONS',
        message: variant.message
      });
    }
    const variantKey = variant.key;

    // Stock is one pool per product, so the cap covers every variant line the
    // buyer already holds, not just this one. The checkout reservation is still
    // the hard guard; this keeps the cart from promising more than exists.
    const otherLines = await prisma.cart_items.aggregate({
      where: { userId, productId, NOT: { variantKey } },
      _sum: { quantity: true }
    });
    const heldElsewhere = otherLines._sum.quantity ?? 0;
    const room = product.stock - heldElsewhere;

    // Two adds can arrive together: a double-click on Add to cart, or the same
    // product in two tabs. A read-then-write loses one of them, and two creates
    // on a line that is not in the cart yet collide on the unique
    // (userId, productId, variantKey) and 500. So the add is one conditional
    // increment, and a create that loses the race falls back to it.
    const cartInclude = {
      product: {
        include: {
          Shop: true,
          images: orderedImages
        }
      }
import prisma from '@packages/libs/prisma';
import { orderedImages } from "@packages/libs/mongo/images-order";
import { pathParam } from "@packages/middleware/params";
import { createLogger } from '@packages/libs/logs/structured-logger';
import { parseLineKey, resolveVariant } from "../utils/variant-key";
import { pruneDeadCartLines } from "../utils/cart-prune";

const logger = createLogger('product-service');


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
    // Only a deleted product's row is left out of the response, though - a
    // product the seller merely deactivated may come back, and the buyer's cart
    // entry with it.
    // A product can also be gone entirely: the cleanup cron hard-deletes
    // soft-deleted products nobody ordered, and a cart row can outlive it.
    // Reading product.isDeleted straight off a null is what turned that into
    // a 500 for the whole cart page.
    //
    // This handler used to delete those rows here, which made a GET change
    // state - the one case neither SameSite=Lax nor the gateway's Origin check
    // covers, since both only stop cross-site POSTs. The delete now happens on
    // the write paths (pruneDeadCartLines, below) and in the weekly cart sweep,
    // so a read only ever reads. Leaving an orphaned line in place until the
    // next write is safe because the response never shows it.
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
      // One product can be several lines, one per variant. The pair
      // (id, variantKey) names a line; id alone does not.
      variantKey: item.variantKey,
      selectedOptions: item.selectedOptions ?? {},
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

    const variant = resolveVariant(product, req.body.selectedOptions);
    if (!variant.ok) {
      return res.status(400).json({
        success: false,
        code: 'INVALID_OPTIONS',
        message: variant.message
      });
    }
    const variantKey = variant.key;

    // Stock is one pool per product, so the cap covers every variant line the
    // buyer already holds, not just this one. The checkout reservation is still
    // the hard guard; this keeps the cart from promising more than exists.
    const otherLines = await prisma.cart_items.aggregate({
      where: { userId, productId, NOT: { variantKey } },
      _sum: { quantity: true }
    });
    const heldElsewhere = otherLines._sum.quantity ?? 0;
    const room = product.stock - heldElsewhere;

    // Two adds can arrive together: a double-click on Add to cart, or the same
    // product in two tabs. A read-then-write loses one of them, and two creates
    // on a line that is not in the cart yet collide on the unique
    // (userId, productId, variantKey) and 500. So the add is one conditional
    // increment, and a create that loses the race falls back to it.
    const cartInclude = {
      product: {
        include: {
          Shop: true,
          images: orderedImages
        }
      }
    } as const;

    const lineWhere = { userId_productId_variantKey: { userId, productId, variantKey } };

    // Housekeeping on a write path, placed after this handler's own validation so
    // a request that is about to be rejected does not pay for a cart read and a
    // product lookup. It must never fail the write the buyer asked for, so a
    // failure is logged and the request continues.
    await pruneDeadCartLines(userId).catch((error: any) => {
      logger.warning(`Could not prune dead cart lines for user ${userId}: ${error?.message ?? error}`);
    });

    const bumpExistingLine = () =>
      prisma.cart_items.updateMany({
        where: {
          userId,
          productId,
          variantKey,
          quantity: { lte: room - quantity }
        },
        data: { quantity: { increment: quantity } }
      });

    const findLine = () =>
      prisma.cart_items.findUnique({
        where: lineWhere,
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
        where: lineWhere,
        select: { id: true }
      });

      if (existingLine) {
        // The line exists, so the guarded increment failed on the stock cap.
        return tooMany();
      }

      if (quantity > room) {
        return tooMany();
      }

      try {
        cartItem = await prisma.cart_items.create({
          data: {
            userId,
            productId,
            quantity,
            variantKey,
            selectedOptions: variant.options
          },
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
    // The line's own key, as getCartItems returned it. Left out, it means the
    // line with no options.
    const variantKey = parseLineKey(req.body.variantKey ?? '');
    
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
    if (variantKey === null) {
      return res.status(400).json({
        success: false,
        message: 'Invalid variantKey'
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

    // Stock is one pool per product: this line may take what the buyer's other
    // variant lines of the product leave.
    const otherLines = await prisma.cart_items.aggregate({
      where: { userId, productId, NOT: { variantKey } },
      _sum: { quantity: true }
    });
    const room = product.stock - (otherLines._sum.quantity ?? 0);
    if (quantity > room) {
      // The number the buyer is refused against is the room left after their
      // other lines of this product, not the product's whole stock: saying
      // "only 10 available" while refusing 2 of them cannot be reconciled.
      return res.status(400).json({
        success: false,
        message: `Only ${Math.max(room, 0)} more of this item can be added: the other lines in your cart already hold the rest`
      });
    }

    // Housekeeping on a write path, placed after this handler's own validation so
    // a request that is about to be rejected does not pay for a cart read and a
    // product lookup. It must never fail the write the buyer asked for, so a
    // failure is logged and the request continues.
    await pruneDeadCartLines(userId).catch((error: any) => {
      logger.warning(`Could not prune dead cart lines for user ${userId}: ${error?.message ?? error}`);
    });

    const updated = await prisma.cart_items.updateMany({
      where: {
        userId,
        productId,
        variantKey
      },
      data: { quantity }
    });

    // A zero here is not "nothing to do": this call asks for a line to change,
    // so a miss means the buyer has no line of this product with that variant
    // key - a stale key from another tab, or a line the prune above just removed
    // because its product died. Answering "updated" over it showed the buyer a
    // quantity the server never stored, and the next cart load put the old one
    // back. The reads above are not a guard: the aggregate sums the buyer's
    // other variant lines and the product read proves the product, not the line.
    if (updated.count === 0) {
      return res.status(404).json({
        success: false,
        message: 'That line is not in your cart, so nothing was changed'
      });
    }

    return res.json({
      success: true,
      message: 'Cart item updated successfully',
      updated: updated.count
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

    // ?variantKey=<key> removes exactly that line, and ?variantKey= (empty)
    // removes the line with no options. Left out, every line of the product
    // goes, which is what a client from before variants expects.
    const rawKey = req.query.variantKey;
    const variantKey = rawKey === undefined ? undefined : parseLineKey(rawKey);
    if (variantKey === null) {
      return res.status(400).json({
        success: false,
        message: 'Invalid variantKey'
      });
    }

    // Housekeeping on a write path, placed after this handler's own validation so
    // a request that is about to be rejected does not pay for a cart read and a
    // product lookup. It must never fail the write the buyer asked for, so a
    // failure is logged and the request continues.
    await pruneDeadCartLines(userId).catch((error: any) => {
      logger.warning(`Could not prune dead cart lines for user ${userId}: ${error?.message ?? error}`);
    });

    await prisma.cart_items.deleteMany({
      where: {
        userId,
        productId,
        ...(variantKey === undefined ? {} : { variantKey })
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
