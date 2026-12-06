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
  addComment,
  toggleLike,
  updateComment,
  deleteComment,
  reportComment,
  getCommentReports,
  reviewCommentReport,
  deleteBlogByAdmin,
  deleteCommentByAdmin,
  uploadBlogImage,
} from "../controllers/blog"; 

import { isSeller, isAdmin, isUser } from "@packages/middleware/authorizeRoles";
import isAuthenticated from "@packages/middleware/isAuthenticated";
import { blogAuthenticatedRateLimiter } from "../middleware/rateLimiter";
import isAuthenticatedFresh from "@packages/middleware/isAuthenticatedFresh";

const router = Router();

// ==================== PUBLIC ROUTES ====================
router.get("/", getAllPublishedBlogs);

// ==================== AUTHENTICATED USER ROUTES ====================
router.post("/:blogId/comments", blogAuthenticatedRateLimiter, isAuthenticated, isUser, addComment);
router.post("/:blogId/likes", blogAuthenticatedRateLimiter, isAuthenticated, isUser, toggleLike);

// New comment management routes
router.put("/comments/:commentId", blogAuthenticatedRateLimiter, isAuthenticated, isUser, updateComment);
router.delete("/comments/:commentId", blogAuthenticatedRateLimiter, isAuthenticated, isUser, deleteComment);
router.post("/comments/:commentId/report", blogAuthenticatedRateLimiter, isAuthenticated, isUser, reportComment);

// ==================== SELLER ROUTES ====================
router.get("/my-blogs", blogAuthenticatedRateLimiter, isAuthenticated, isSeller, getMyBlogs);
router.get("/my-blogs/:blogId", blogAuthenticatedRateLimiter, isAuthenticated, isSeller, getMyBlogById);

// Create a new blog post
router.post("/", blogAuthenticatedRateLimiter, isAuthenticated, isSeller, createBlog);

// Update a specific blog post by ID
router.put("/:blogId", blogAuthenticatedRateLimiter, isAuthenticated, isSeller, updateBlog);

// Delete a specific blog post by ID
router.delete("/:blogId", blogAuthenticatedRateLimiter, isAuthenticated, isSeller, deleteBlog);

// ==================== ADMIN ROUTES ====================
// Get all blogs with optional status filter
router.get("/admin/all", blogAuthenticatedRateLimiter, isAuthenticated, isAdmin, getAllBlogsForAdmin);

// Moderation writes change what the public reads, so they take a fresh admin
// session like every other admin write.

// Publish a pending blog post
router.put("/admin/:blogId/publish", blogAuthenticatedRateLimiter, isAuthenticatedFresh, isAdmin, publishBlog);

// Reject a pending blog post
router.put("/admin/:blogId/reject", blogAuthenticatedRateLimiter, isAuthenticatedFresh, isAdmin, rejectBlog);

// Remove an accepted or rejected post outright (soft delete)
router.delete("/admin/:blogId", blogAuthenticatedRateLimiter, isAuthenticatedFresh, isAdmin, deleteBlogByAdmin);

// Remove a comment directly, without waiting for a report against it
router.delete("/admin/comments/:commentId", blogAuthenticatedRateLimiter, isAuthenticatedFresh, isAdmin, deleteCommentByAdmin);

// Comment report management routes
router.get("/admin/reports", blogAuthenticatedRateLimiter, isAuthenticated, isAdmin, getCommentReports);
router.put("/admin/reports/:reportId/review", blogAuthenticatedRateLimiter, isAuthenticatedFresh, isAdmin, reviewCommentReport);

// Image upload route
router.post("/upload-image", blogAuthenticatedRateLimiter, isAuthenticated, isSeller, uploadBlogImage);

// public should be at the end i dont know why :)
router.get("/:blogId", getBlogById);
export default router;
