import express, { Router } from "express";
import {
  getCategoriesWithCount,
  getBestSellersByCategory,
  getBrandsShowcase,
  getThreeProducts,
  getNewProducts,
  getColorsWithCount,
  createDiscountCodes,
  createProduct,
  deleteDiscountCode,
  deleteProduct,
  deleteProductImage,
  getAllEvents,
  getAllProducts,
  getCategories,
  getDiscountCodes,
  getFilteredEvents,
  getFilteredProducts,
  getFilteredShops,
  getTodaysDeals,
  getProductDetails,
  getShopProducts,
  restoreProduct,
  searchProducts,
  topShops,
  updateProduct,
  updateProductImages,
  uploadProductImage,
  searchAdvanced,
  getSearchSuggestions,
  getPopularSearches,
  getSearchFilters,
  getPriceCeiling,
  getTrendingProducts,
  getSellerProductCategories,
  adminDeleteProduct,
  adminUpdateProduct,
  adminRestoreProduct,
  createProductReview,
  deleteProductReview,
  getProductReviews,
  getUserProductReview,
} from "../controllers/product";
import { trackEvent } from "../controllers/track";
import isAuthenticated from "@packages/middleware/isAuthenticated";
import { cacheProductList, clearProductListCache } from "../middleware/response-cache";
import { hasUserAccount, isAdmin, isVerifiedSeller } from "@packages/middleware/authorizeRoles";
import {
  searchRateLimiter,
  suggestionsRateLimiter,
  filtersRateLimiter,
  popularSearchesRateLimiter,
} from "../middleware/rateLimiter";

const router: Router = express.Router();

router.get("/get-categories", getCategories);
// storefront analytics events for the logged-in user
router.post("/track-event", isAuthenticated, hasUserAccount, trackEvent);
// product reviews (authenticated users)
// A review changes the rating the cached lists show, so it clears them too.
router.post("/create-review", isAuthenticated, hasUserAccount, clearProductListCache, createProductReview);
router.delete("/delete-review", isAuthenticated, hasUserAccount, clearProductListCache, deleteProductReview);
router.post(
  "/create-discount-code",
  isAuthenticated,
  isVerifiedSeller,
  createDiscountCodes
);
router.get("/get-seller-categories", isAuthenticated, isVerifiedSeller, getSellerProductCategories);
router.get("/get-discount-codes", isAuthenticated, isVerifiedSeller, getDiscountCodes);
router.delete(
  "/delete-discount-code/:id",
  isAuthenticated,
  isVerifiedSeller,
  deleteDiscountCode
);
router.post(
  "/upload-product-image",
  isAuthenticated,
  isVerifiedSeller,
  uploadProductImage
);
router.delete(
  "/delete-product-image",
  isAuthenticated,
  isVerifiedSeller,
  deleteProductImage
);
router.post(
  "/create-product",
  isAuthenticated,
  isVerifiedSeller,
  clearProductListCache,
  createProduct
);
router.get("/get-shop-products", isAuthenticated, isVerifiedSeller, getShopProducts);

router.delete(
  "/delete-product/:productId",
  isAuthenticated,
  isVerifiedSeller,
  clearProductListCache,
  deleteProduct
);
router.put(
  "/update-product/:productId",
  isAuthenticated,
  isVerifiedSeller,
  clearProductListCache,
  updateProduct
);
router.put(
  "/update-product-images/:productId",
  isAuthenticated,
  isVerifiedSeller,
  clearProductListCache,
  updateProductImages
);
router.put(
  "/restore-product/:productId",
  isAuthenticated,
  isVerifiedSeller,
  clearProductListCache,
  restoreProduct
);

// Admin moderation routes. The seller routes above insist on a verified seller
// and on owning the product, which is why the admin dashboard's Edit / Delete /
// Restore used to 403 on every product. Same controllers, admin guard instead.
router.delete(
  "/admin-delete-product/:productId",
  isAuthenticated,
  isAdmin,
  clearProductListCache,
  adminDeleteProduct
);
router.put(
  "/admin-update-product/:productId",
  isAuthenticated,
  isAdmin,
  clearProductListCache,
  adminUpdateProduct
);
router.put(
  "/admin-restore-product/:productId",
  isAuthenticated,
  isAdmin,
  clearProductListCache,
  adminRestoreProduct
);

router.get("/get-all-products", getAllProducts);
router.get("/get-all-events", getAllEvents);
router.get("/get-product/:slug", getProductDetails);
router.get("/get-reviews/:id", getProductReviews);
router.get("/get-user-review/:id", isAuthenticated, hasUserAccount, getUserProductReview);
router.get("/get-filtered-products", getFilteredProducts);
router.get("/get-filtered-offers", getFilteredEvents);
router.get("/get-todays-deals", cacheProductList(30), getTodaysDeals);
router.get("/get-trending-products", cacheProductList(30), getTrendingProducts);
router.get("/get-filtered-shops", getFilteredShops);
router.get("/search-products", searchRateLimiter, searchProducts);
router.get("/search-advanced", searchRateLimiter, searchAdvanced);
router.get("/search-suggestions", suggestionsRateLimiter, getSearchSuggestions);
router.get("/search-popular", popularSearchesRateLimiter, getPopularSearches);
router.get("/search-filters", filtersRateLimiter, getSearchFilters);
router.get("/price-ceiling", cacheProductList(30), getPriceCeiling);
router.get("/top-shops", cacheProductList(30), topShops);
router.get("/categories-with-count", cacheProductList(30), getCategoriesWithCount);
router.get("/colors-with-count", cacheProductList(30), getColorsWithCount);
router.get("/best-sellers", cacheProductList(30), getBestSellersByCategory);
router.get("/brands/showcase", cacheProductList(30), getBrandsShowcase);
router.get("/get-three-products", cacheProductList(30), getThreeProducts);
router.get("/get-new-products", cacheProductList(30), getNewProducts);
export default router;
