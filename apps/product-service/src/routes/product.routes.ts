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
  uploadProductImage,
  searchAdvanced,
  getSearchSuggestions,
  getPopularSearches,
  getSearchFilters,
  getTrendingProducts,
  getSellerProductCategories,
  createProductReview,
  deleteProductReview,
  getProductReviews,
  getUserProductReview,
} from "../controllers/product";
import isAuthenticated from "@packages/middleware/isAuthenticated";
import { isVerifiedSeller } from "@packages/middleware/authorizeRoles";
import {
  searchRateLimiter,
  suggestionsRateLimiter,
  filtersRateLimiter,
  popularSearchesRateLimiter,
} from "../middleware/rateLimiter";

const router: Router = express.Router();

router.get("/get-categories", getCategories);
// product reviews (authenticated users)
router.post("/create-review", isAuthenticated, createProductReview);
router.delete("/delete-review", isAuthenticated, deleteProductReview);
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
  createProduct
);
router.get("/get-shop-products", isAuthenticated, isVerifiedSeller, getShopProducts);

router.delete(
  "/delete-product/:productId",
  isAuthenticated,
  isVerifiedSeller,
  deleteProduct
);
router.put(
  "/update-product/:productId",
  isAuthenticated,
  isVerifiedSeller,
  updateProduct
);
router.put(
  "/restore-product/:productId",
  isAuthenticated,
  isVerifiedSeller,
  restoreProduct
);

router.get("/get-all-products", getAllProducts);
router.get("/get-all-events", getAllEvents);
router.get("/get-product/:slug", getProductDetails);
router.get("/get-reviews/:id", getProductReviews);
router.get("/get-user-review/:id", isAuthenticated, getUserProductReview);
router.get("/get-filtered-products", getFilteredProducts);
router.get("/get-filtered-offers", getFilteredEvents);
router.get("/get-todays-deals", getTodaysDeals);
router.get("/get-trending-products", getTrendingProducts);
router.get("/get-filtered-shops", getFilteredShops);
router.get("/search-products", searchRateLimiter, searchProducts);
router.get("/search-advanced", searchRateLimiter, searchAdvanced);
router.get("/search-suggestions", suggestionsRateLimiter, getSearchSuggestions);
router.get("/search-popular", popularSearchesRateLimiter, getPopularSearches);
router.get("/search-filters", filtersRateLimiter, getSearchFilters);
router.get("/top-shops", topShops);
router.get("/categories-with-count", getCategoriesWithCount);
router.get("/colors-with-count", getColorsWithCount);
router.get("/best-sellers", getBestSellersByCategory);
router.get("/brands/showcase", getBrandsShowcase);
router.get("/get-three-products", getThreeProducts);
router.get("/get-new-products", getNewProducts);
export default router;
