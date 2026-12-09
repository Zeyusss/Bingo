import { Router } from "express";
import {
  
  createBlog,
  updateBlog,
  deleteBlog,
  getMyBlogs,
  getMyBlogById,

  getAllBlogsForAdmin,
  publishBlog,
  rejectBlog,

 
  getAllPublishedBlogs,
  getBlogById,
  getBlogComments,
  getMyCommentIds,
  addComment,
  toggleLike,
  getMyLike,
  updateComment,
  deleteComment,
  reportComment,
  getCommentReports,
  reviewCommentReport,
  deleteBlogByAdmin,
  deleteCommentByAdmin,
  uploadBlogImage,
  deleteBlogImage,
} from "../controllers/blog"; 

import { isSeller, isAdmin, isUser } from "@packages/middleware/authorizeRoles";
import isAuthenticated from "@packages/middleware/isAuthenticated";
import {
  blogAuthenticatedRateLimiter,
  blogPublicRateLimiter,
} from "../middleware/rateLimiter";
import isAuthenticatedFresh from "@packages/middleware/isAuthenticatedFresh";
import { requireCsrf } from "@packages/middleware/csrf";

const router = Router();

// Row 299: the double-submit token auth-service has carried since row 297, scoped
// to the role each route already guards. The three names are the ones
// scripts/check-route-guards.js reads, so a route added without one fails there
// instead of shipping the gap. Each accepts only a session of its own role, which
// is why it sits behind that role's guard and not before it: a request with no
// session still gets the guard's answer.
const userCsrf = requireCsrf(["user"]);
const sellerCsrf = requireCsrf(["seller"]);
const adminCsrf = requireCsrf(["admin"]);

// ==================== PUBLIC ROUTES ====================
// Row 377: every public read carries the public limiter. The post list and the
// single post had none, and CodeQL rates an unrated handler that performs
// authorization - here the status and seller filters inside the handler - as a
// high-severity finding. Same limiter, same key and same env override for all
// three: a rule that depends on which route a caller lands on is not a rule.
router.get("/", blogPublicRateLimiter, getAllPublishedBlogs);

// ==================== AUTHENTICATED USER ROUTES ====================
router.post("/:blogId/comments", blogAuthenticatedRateLimiter, isAuthenticated, isUser, userCsrf, addComment);
router.post("/:blogId/likes", blogAuthenticatedRateLimiter, isAuthenticated, isUser, userCsrf, toggleLike);

// Row 376: the caller's own like state. The public post payload counts likes and
// names nobody, so this is where a signed-in reader learns whether one of them is
// theirs. A read, so no CSRF token.
router.get("/:blogId/likes/me", blogAuthenticatedRateLimiter, isAuthenticated, isUser, getMyLike);

// New comment management routes
router.put("/comments/:commentId", blogAuthenticatedRateLimiter, isAuthenticated, isUser, userCsrf, updateComment);
router.delete("/comments/:commentId", blogAuthenticatedRateLimiter, isAuthenticated, isUser, userCsrf, deleteComment);
router.post("/comments/:commentId/report", blogAuthenticatedRateLimiter, isAuthenticated, isUser, userCsrf, reportComment);

// ==================== SELLER ROUTES ====================
router.get("/my-blogs", blogAuthenticatedRateLimiter, isAuthenticated, isSeller, getMyBlogs);
router.get("/my-blogs/:blogId", blogAuthenticatedRateLimiter, isAuthenticated, isSeller, getMyBlogById);

// Create a new blog post
router.post("/", blogAuthenticatedRateLimiter, isAuthenticated, isSeller, sellerCsrf, createBlog);

// Update a specific blog post by ID
router.put("/:blogId", blogAuthenticatedRateLimiter, isAuthenticated, isSeller, sellerCsrf, updateBlog);

// Delete a specific blog post by ID
router.delete("/:blogId", blogAuthenticatedRateLimiter, isAuthenticated, isSeller, sellerCsrf, deleteBlog);

// ==================== ADMIN ROUTES ====================
// Get all blogs with optional status filter
router.get("/admin/all", blogAuthenticatedRateLimiter, isAuthenticated, isAdmin, getAllBlogsForAdmin);

// Moderation writes change what the public reads, so they take a fresh admin
// session like every other admin write.

// Publish a pending blog post
router.put("/admin/:blogId/publish", blogAuthenticatedRateLimiter, isAuthenticatedFresh, isAdmin, adminCsrf, publishBlog);

// Reject a pending blog post
router.put("/admin/:blogId/reject", blogAuthenticatedRateLimiter, isAuthenticatedFresh, isAdmin, adminCsrf, rejectBlog);

// Remove an accepted or rejected post outright (soft delete)
router.delete("/admin/:blogId", blogAuthenticatedRateLimiter, isAuthenticatedFresh, isAdmin, adminCsrf, deleteBlogByAdmin);

// Remove a comment directly, without waiting for a report against it
router.delete("/admin/comments/:commentId", blogAuthenticatedRateLimiter, isAuthenticatedFresh, isAdmin, adminCsrf, deleteCommentByAdmin);

// Comment report management routes
router.get("/admin/reports", blogAuthenticatedRateLimiter, isAuthenticated, isAdmin, getCommentReports);
router.put("/admin/reports/:reportId/review", blogAuthenticatedRateLimiter, isAuthenticatedFresh, isAdmin, adminCsrf, reviewCommentReport);

// Image upload route
router.post("/upload-image", blogAuthenticatedRateLimiter, isAuthenticated, isSeller, sellerCsrf, uploadBlogImage);

// Row 380: an upload is recorded against the seller's shop and can be removed
// again. A delete, so it carries the CSRF token like the other seller writes.
router.delete("/images/:fileId", blogAuthenticatedRateLimiter, isAuthenticated, isSeller, sellerCsrf, deleteBlogImage);

// public should be at the end i dont know why :)
// Row 377: a page of comments at a time. Public, like the post it belongs to,
// gated by the same "is this post visible" check, and the only public read here
// that carries a limiter - a caller chooses the page, so the cost follows the
// request rather than the row.
router.get("/:blogId/comments", blogPublicRateLimiter, getBlogComments);
// Row 439: the caller's own comment ids, behind the ordinary guards. The public
// comments read above no longer names an account, so this is how the page knows
// which of its comments are its own to edit.
router.get(
  "/:blogId/comments/mine",
  blogAuthenticatedRateLimiter,
  isAuthenticated,
  isUser,
  getMyCommentIds
);
router.get("/:blogId", blogPublicRateLimiter, getBlogById);
export default router;
