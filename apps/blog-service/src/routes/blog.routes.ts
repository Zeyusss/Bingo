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
import isAuthenticatedFresh from "@packages/middleware/isAuthenticatedFresh";

const router = Router();

// ==================== PUBLIC ROUTES ====================
router.get("/", getAllPublishedBlogs);

// ==================== AUTHENTICATED USER ROUTES ====================
router.post("/:blogId/comments", isAuthenticated, isUser, addComment);
router.post("/:blogId/likes", isAuthenticated, isUser, toggleLike);

// New comment management routes
router.put("/comments/:commentId", isAuthenticated, isUser, updateComment);
router.delete("/comments/:commentId", isAuthenticated, isUser, deleteComment);
router.post("/comments/:commentId/report", isAuthenticated, isUser, reportComment);

// ==================== SELLER ROUTES ====================
router.get("/my-blogs", isAuthenticated, isSeller, getMyBlogs);
router.get("/my-blogs/:blogId", isAuthenticated, isSeller, getMyBlogById);

// Create a new blog post
router.post("/", isAuthenticated, isSeller, createBlog);

// Update a specific blog post by ID
router.put("/:blogId", isAuthenticated, isSeller, updateBlog);

// Delete a specific blog post by ID
router.delete("/:blogId", isAuthenticated, isSeller, deleteBlog);

// ==================== ADMIN ROUTES ====================
// Get all blogs with optional status filter
router.get("/admin/all", isAuthenticated, isAdmin, getAllBlogsForAdmin);

// Moderation writes change what the public reads, so they take a fresh admin
// session like every other admin write.

// Publish a pending blog post
router.put("/admin/:blogId/publish", isAuthenticatedFresh, isAdmin, publishBlog);

// Reject a pending blog post
router.put("/admin/:blogId/reject", isAuthenticatedFresh, isAdmin, rejectBlog);

// Remove an accepted or rejected post outright (soft delete)
router.delete("/admin/:blogId", isAuthenticatedFresh, isAdmin, deleteBlogByAdmin);

// Remove a comment directly, without waiting for a report against it
router.delete("/admin/comments/:commentId", isAuthenticatedFresh, isAdmin, deleteCommentByAdmin);

// Comment report management routes
router.get("/admin/reports", isAuthenticated, isAdmin, getCommentReports);
router.put("/admin/reports/:reportId/review", isAuthenticatedFresh, isAdmin, reviewCommentReport);

// Image upload route
router.post("/upload-image", isAuthenticated, isSeller, uploadBlogImage);

// public should be at the end i dont know why :)
router.get("/:blogId", getBlogById);
export default router;
