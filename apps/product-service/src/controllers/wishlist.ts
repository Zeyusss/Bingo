import { Request, Response } from 'express';
import prisma from '@packages/libs/prisma';
import { orderedImages } from "@packages/libs/mongo/images-order";
import { pathParam } from "@packages/middleware/params";

// Get user's wishlist items
// A product that was deleted or is no longer active cannot be bought, so it does not belong in a wishlist.
export const isListedProduct = (product: any) =>
  !!product && product.isDeleted !== true && product.status === 'Active';

export const getWishlistItems = async (req: Request, res: Response) => {
  try {
    const userId = (req as any).user?.id;
    
    if (!userId) {
      return res.status(401).json({
        success: false,
        message: 'User not authenticated'
      });
    }

    const wishlistItems = await prisma.wishlist_items.findMany({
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

    const transformedItems = wishlistItems.filter(item => isListedProduct(item.product)).map(item => ({
      id: item.product.id,
      title: item.product.title,
      price: item.product.sale_price || item.product.regular_price,
      regular_price: item.product.regular_price,
      sale_price: item.product.sale_price,
      image: item.product.images[0]?.url || '',
      shopId: item.product.shopId,
      stock: item.product.stock,
      slug: item.product.slug,
      wishlistItemId: item.id,
      createdAt: item.createdAt
    }));

    return res.json({
      success: true,
      wishlist: transformedItems
    });
  } catch (error: any) {
    console.error('Error fetching wishlist items:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error'
    });
  }
};

// Add item to wishlist
export const addToWishlist = async (req: Request, res: Response) => {
  try {
    const userId = (req as any).user?.id;
    const { productId } = req.body;
    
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

    if (!/^[0-9a-fA-F]{24}$/.test(productId)) {
      return res.status(400).json({
        success: false,
        message: 'Invalid productId format'
      });
    }


    const product = await prisma.products.findUnique({
      where: { id: productId }
    });

    if (!isListedProduct(product)) {
      return res.status(404).json({
        success: false,
        message: 'Product not found'
      });
    }

    
    const existingWishlistItem = await prisma.wishlist_items.findUnique({
      where: {
        userId_productId: {
          userId,
          productId
        }
      }
    });

    if (existingWishlistItem) {
      return res.status(400).json({
        success: false,
        message: 'Item already in wishlist'
      });
    }


    const newWishlistItem = await prisma.wishlist_items.create({
      data: {
        userId,
        productId
      },
      include: {
        product: {
          include: {
            Shop: true,
            images: orderedImages
          }
        }
      }
    });

    return res.json({
      success: true,
      message: 'Item added to wishlist successfully',
      wishlistItem: newWishlistItem
    });
  } catch (error: any) {
    console.error('Error adding to wishlist:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error'
    });
  }
};

// Remove item from wishlist
export const removeFromWishlist = async (req: Request, res: Response) => {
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

    const deletedItem = await prisma.wishlist_items.deleteMany({
      where: {
        userId,
        productId
      }
    });

    if (deletedItem.count === 0) {
      return res.status(404).json({
        success: false,
        message: 'Item not found in wishlist'
      });
    }

    return res.json({
      success: true,
      message: 'Item removed from wishlist successfully'
    });
  } catch (error: any) {
    console.error('Error removing from wishlist:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error'
    });
  }
};

// Clear entire wishlist
export const clearWishlist = async (req: Request, res: Response) => {
  try {
    const userId = (req as any).user?.id;
    
    if (!userId) {
      return res.status(401).json({
        success: false,
        message: 'User not authenticated'
      });
    }

    await prisma.wishlist_items.deleteMany({
      where: { userId }
    });

    return res.json({
      success: true,
      message: 'Wishlist cleared successfully'
    });
  } catch (error: any) {
    console.error('Error clearing wishlist:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error'
    });
  }
};

// Check if item is in wishlist
export const isInWishlist = async (req: Request, res: Response) => {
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

    const wishlistItem = await prisma.wishlist_items.findUnique({
      where: {
        userId_productId: {
          userId,
          productId
        }
      }
    });

    return res.json({
      success: true,
      isInWishlist: !!wishlistItem
    });
  } catch (error: any) {
    console.error('Error checking wishlist status:', error);
    return res.status(500).json({
      success: false,
      message: 'Internal server error'
    });
  }
};
