import { Request as ExpressRequest, Response, NextFunction } from "express";
import { BlogStatus, Prisma, users, sellers, UserRole } from "@prisma/client";
import { BusinessEventLogger } from "@packages/middleware/logging.middleware";
import {
  AuthError,
  BadRequestError,
  NotFoundError,
  ForbiddenError,
} from "@packages/error-handler"; 
import prisma from "@packages/libs/prisma";
import { sanitizeRichHtml, withCleanContent } from "@packages/libs/validation/sanitizeHtml";
import { isValidImageBase64 } from "@packages/libs/validation/validateImageBase64";
import { imagekit } from "@packages/libs/imagekit";
import { maskDeletedAuthors } from "@packages/utils/mask-deleted-author";
import { pathParam } from "@packages/middleware/params";
import {
  blogAdminAuthorSelect,
  blogAuthorSelect,
  pickBlogAdminAuthor,
  pickBlogAuthor,
} from "@packages/libs/user-view";


type SellerRole = "SELLER";
interface AuthRequest extends ExpressRequest {
  user?: users;
  seller?: sellers;
  role?: UserRole | SellerRole;
  logger?: BusinessEventLogger;
  requestId?: string;
}

const OBJECT_ID = /^[0-9a-fA-F]{24}$/;
const MAX_COMMENT_LENGTH = 2000;

// Blog fields must be strings of a sane size (an object used to crash with a 500).
// Returns an error message, or null when fine. With requireAll, title and content must be present.
export function checkBlogFields(
  body: { title?: unknown; content?: unknown; coverImage?: unknown },
  requireAll: boolean,
): string | null {
  const { title, content, coverImage } = body;
  if (title !== undefined || requireAll) {
    if (typeof title !== "string" || !title.trim()) {
      return "Title and content are required and cannot be empty";
    }
    if (title.length > 200) return "Title is too long (max 200 characters)";
  }
  if (content !== undefined || requireAll) {
    if (typeof content !== "string" || !content.trim()) {
      return "Title and content are required and cannot be empty";
    }
    if (content.length > 200_000) return "Content is too long";
  }
  if (coverImage !== undefined && coverImage !== null) {
    if (typeof coverImage !== "string" || coverImage.length > 2000) {
      return "Cover image isn't valid";
    }
  }
  return null;
}

// --- SELLER ACTIONS ---
export const createBlog = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
) => {
  try {
    const sellerId = req.seller?.id;
    const { title, content, coverImage } = req.body;

    if (!sellerId) {
      throw new AuthError("Unauthorized: Not a seller");
    }
    const fieldError = checkBlogFields(req.body, true);
    if (fieldError) {
      return res.status(400).json({ status: "error", message: fieldError });
    }

    const blog = await prisma.blog.create({
      data: {
        title,
        content: sanitizeRichHtml(content),
        coverImage,
        status: BlogStatus.Pending,
        author: { connect: { id: sellerId } },
      },
    });

    await req.logger?.logUserAction("Created blog", sellerId, {
      blogId: blog.id,
      title,
    });

    return res.status(201).json({
      state: true,
      message: "Blog created and is pending review.",
      data: blog,
    });
  } catch (error) {
    return next(error);
  }
};

export const updateBlog = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
) => {
  try {
    const sellerId = req.seller?.id;
    const blogId = pathParam(req, "blogId");

    if (!/^[0-9a-fA-F]{24}$/.test(blogId)) {
      return res.status(400).json({ status: "error", message: "Invalid blogId format" });
    }

    const { title, content, coverImage } = req.body;

    if (!sellerId) {
      throw new AuthError("Unauthorized: Not a seller");
    }

    const blog = await prisma.blog.findFirst({
      where: { id: blogId, authorId: sellerId, isDeleted: false },
    });
    if (!blog) {
      throw new NotFoundError("Blog not found or permission denied");
    }
    // Accepted and Pending blogs can be edited. Either way the blog goes back to Pending,
    // so an edit never approves anything. Rejected blogs keep their own flow.
    if (blog.status !== BlogStatus.Accepted && blog.status !== BlogStatus.Pending) {
      throw new ForbiddenError("Only Accepted or Pending blogs can be updated");
    }

    const fieldError = checkBlogFields(req.body, false);
    if (fieldError) {
      return res.status(400).json({ status: "error", message: fieldError });
    }

    const updatedBlog = await prisma.blog.update({
      where: { id: blogId },
      data: { title, content: content === undefined ? undefined : sanitizeRichHtml(content), coverImage, status: BlogStatus.Pending },
    });

    await req.logger?.logUserAction("Updated blog", sellerId, {
      blogId: updatedBlog.id,
    });

    return res.json({
      state: true,
      message: "Blog updated and resubmitted for review.",
      data: updatedBlog,
    });
  } catch (error) {
    return next(error);
  }
};

export const deleteBlog = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
) => {
  try {
    const sellerId = req.seller?.id;
    const blogId = pathParam(req, "blogId");

    if (!/^[0-9a-fA-F]{24}$/.test(blogId)) {
      return res.status(400).json({ status: "error", message: "Invalid blogId format" });
    }

    if (!sellerId) {
      throw new AuthError("Unauthorized: Not a seller");
    }

    const blog = await prisma.blog.findFirst({
      where: { id: blogId, authorId: sellerId, isDeleted: false },
    });
    if (!blog) {
      throw new NotFoundError("Blog not found or permission denied.");
    }

    await prisma.blog.update({
      where: { id: blogId },
      data: { isDeleted: true, deletedAt: new Date() },
    });

    await req.logger?.logUserAction("Deleted blog", sellerId, { blogId });

    return res.json({ state: true, message: "Blog deleted successfully." });
  } catch (error) {
     return next(error);
  }
};

export const getMyBlogs = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
) => {
  try {
    const sellerId = req.seller?.id;
    if (!sellerId) {
      throw new AuthError("Unauthorized: Not a seller");
    }

    const blogs = await prisma.blog.findMany({
      where: { authorId: sellerId, isDeleted: false },
      orderBy: { createdAt: "desc" },
    });

    return res.json({ state: true, data: blogs.map(withCleanContent) });
  } catch (error) {
     return next(error);
  }
};

// --- ADMIN ACTIONS ---

export const getAllBlogsForAdmin = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
) => {
  try {
    if (req.role !== UserRole.admin) {
      throw new ForbiddenError("Access denied");
    }

    const { status } = req.query;
    const where: any = { isDeleted: false };
    if (status && Object.values(BlogStatus).includes(status as BlogStatus)) {
      where.status = status;
    }

    const blogs = await prisma.blog.findMany({
      where,
      // The list prints the author's name and email. `omit: { password: true }`
      // was the whole guard, so the seller row's verification documents and its
      // token version came with it.
      include: { author: { select: blogAdminAuthorSelect() } },
      orderBy: { createdAt: "desc" },
    });

    return res.json({
      state: true,
      data: blogs.map((blog: any) =>
        withCleanContent({ ...blog, author: pickBlogAdminAuthor(blog.author) })
      ),
    });
  } catch (error) {
     return next(error);
  }
};

export const publishBlog = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
) => {
  try {
    if (req.role !== UserRole.admin) {
      throw new ForbiddenError("Access denied");
    }

    const blogId = pathParam(req, "blogId");

    if (!/^[0-9a-fA-F]{24}$/.test(blogId)) {
      return res.status(400).json({ status: "error", message: "Invalid blogId format" });
    }

    const adminId = req.user?.id;

    if (!adminId) {
      throw new AuthError("Unauthorized: Admin ID not found");
    }

    // Pending is the normal case. A rejected post has to be re-approvable too:
    // otherwise a rejection was final even when it was a mistake.
    const blog = await prisma.blog.findFirst({
      where: { id: blogId, status: { in: [BlogStatus.Pending, BlogStatus.Rejected] }, isDeleted: false },
      // Row 378: the author's state decides whether the post can be served at
      // all, and both public reads require a live author.
      select: { id: true, author: { select: { isDeleted: true } } },
    });
    if (!blog) {
      throw new NotFoundError("Pending or rejected blog not found.");
    }

    // Row 378: publishing a post whose seller is deleted answers "published" and
    // then serves it to nobody - the public reads require `author: { isDeleted:
    // false }`. The admin is told the reason instead, and nothing is written, so
    // the post stays where the queue can see it.
    if (blog.author?.isDeleted) {
      return res.status(409).json({
        status: "error",
        message: "This post's seller account is deleted, so publishing it would not make it visible. Restore the seller first.",
        authorState: "deleted",
      });
    }

    await prisma.blog.update({
      where: { id: blogId },
      data: {
        status: BlogStatus.Accepted,
        reviewedBy: adminId,
        reviewedAt: new Date(),
      },
    });

    await req.logger?.logUserAction("Published blog", adminId, { blogId });

    return res.json({ state: true, message: "Blog published successfully." });
  } catch (error) {
     return next(error);
  }
};

export const rejectBlog = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
) => {
  try {
    if (req.role !== UserRole.admin) {
      throw new ForbiddenError("Access denied");
    }

    const blogId = pathParam(req, "blogId");

    if (!/^[0-9a-fA-F]{24}$/.test(blogId)) {
      return res.status(400).json({ status: "error", message: "Invalid blogId format" });
    }

    const adminId = req.user?.id;

    if (!adminId) {
      throw new AuthError("Unauthorized: Admin ID not found");
    }

    // Rejecting an accepted post is how an admin takes a published post down:
    // there was no other path, so anything already live was permanent.
    const blog = await prisma.blog.findFirst({
      where: { id: blogId, status: { in: [BlogStatus.Pending, BlogStatus.Accepted] }, isDeleted: false },
    });
    if (!blog) {
      throw new NotFoundError("Pending or accepted blog not found.");
    }

    await prisma.blog.update({
      where: { id: blogId },
      data: {
        status: BlogStatus.Rejected,
        reviewedBy: adminId,
        reviewedAt: new Date(),
      },
    });

    await req.logger?.logUserAction("Rejected blog", adminId, { blogId });

    return res.json({ state: true, message: "Blog rejected successfully." });
  } catch (error) {
     return next(error);
  }
};

// An admin removing a post outright. Soft delete, like every other removal in
// this app, and it works whatever the post's status: spam or a legal takedown
// is not a moderation decision that waits on Pending.
export const deleteBlogByAdmin = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
) => {
  try {
    if (req.role !== UserRole.admin) {
      throw new ForbiddenError("Access denied");
    }

    const blogId = pathParam(req, "blogId");
    if (!/^[0-9a-fA-F]{24}$/.test(blogId)) {
      return res.status(400).json({ status: "error", message: "Invalid blogId format" });
    }

    const adminId = req.user?.id;
    if (!adminId) throw new AuthError("Unauthorized: Admin ID not found");

    const blog = await prisma.blog.findFirst({
      where: { id: blogId, isDeleted: false },
      select: { id: true, status: true },
    });
    if (!blog) throw new NotFoundError("Blog not found");

    await prisma.blog.update({
      where: { id: blogId },
      data: { isDeleted: true, deletedAt: new Date(), reviewedBy: adminId, reviewedAt: new Date() },
    });

    await req.logger?.logUserAction("Deleted blog (admin)", adminId, {
      blogId,
      previousStatus: blog.status,
    });

    return res.json({ state: true, message: "Blog removed." });
  } catch (error) {
    return next(error);
  }
};

// An admin removing a comment directly. Until now a comment could only be
// removed by its author or as part of reviewing someone's report, so an
// obvious abuse with no report against it had to stay up.
export const deleteCommentByAdmin = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
) => {
  try {
    if (req.role !== UserRole.admin) {
      throw new ForbiddenError("Access denied");
    }

    const commentId = pathParam(req, "commentId");
    if (!/^[0-9a-fA-F]{24}$/.test(commentId)) {
      return res.status(400).json({ status: "error", message: "Invalid commentId format" });
    }

    const adminId = req.user?.id;
    if (!adminId) throw new AuthError("Unauthorized: Admin ID not found");

    const comment = await prisma.blogComment.findFirst({
      where: { id: commentId, isDeleted: false },
      select: { id: true, blogId: true },
    });
    if (!comment) throw new NotFoundError("Comment not found");

    await prisma.blogComment.update({
      where: { id: commentId },
      data: { isDeleted: true, deletedAt: new Date() },
    });

    // Any open reports about it are settled by the removal. The count is read
    // because a failure here used to be invisible in the worst way: the comment
    // was already deleted, the handler answered 500, and the admin's retry found
    // no comment (404) - so the reports stayed PENDING for good and the queue
    // kept showing reports about a comment that no longer exists. The removal is
    // what happened, so it is reported as such, and a failed settle is said out
    // loud rather than turned into an error about the delete.
    const settledReports = await prisma.blogCommentReport
      .updateMany({
        where: { commentId, status: "PENDING" },
        data: { status: "REVIEWED", reviewedBy: adminId, reviewedAt: new Date() },
      })
      .catch((settleError: any) => {
        console.error(
          `Comment ${commentId} was deleted, but its open reports could not be settled, so they stay PENDING in the moderation queue: ${settleError}`
        );
        return null;
      });
    if (settledReports && settledReports.count > 0) {
      // The removal decided these reports without anyone reading them, which is
      // what the queue's record should say.
      await req.logger?.logUserAction("Settled comment reports by deletion", adminId, {
        commentId,
        reports: settledReports.count,
      });
    }

    await req.logger?.logUserAction("Deleted comment (admin)", adminId, {
      commentId,
      blogId: comment.blogId,
    });

    return res.json({ success: true, message: "Comment deleted." });
  } catch (error) {
    return next(error);
  }
};

// --- USER ACTIONS ---
export const updateComment = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
) => {
  try {
    const userId = req.user?.id;
    const commentId = pathParam(req, "commentId");

    if (!/^[0-9a-fA-F]{24}$/.test(commentId)) {
      return res.status(400).json({ status: "error", message: "Invalid commentId format" });
    }

    const { content } = req.body;

    if (!userId) throw new AuthError("Unauthorized: Not a user");
    if (typeof content !== "string" || !content.trim()) {
      throw new BadRequestError("Content is required");
    }
    if (content.length > MAX_COMMENT_LENGTH) {
      throw new BadRequestError(`Comment is too long (max ${MAX_COMMENT_LENGTH} characters)`);
    }

    const comment = await prisma.blogComment.findFirst({
      where: {
        id: commentId,
        userId,
        isDeleted: false,
      },
    });

    if (!comment) {
      throw new NotFoundError("Comment not found or permission denied");
    }

  
    const updatedComment = await prisma.blogComment.update({
      where: { id: commentId },
      data: { content },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            avatar: {
              select: {
                url: true,
              },
            },
          },
        },
      },
    });

    await req.logger?.logUserAction("Updated comment", userId, {
      commentId: updatedComment.id,
      blogId: updatedComment.blogId,
    });

    return res.json({
      success: true,
      message: "Comment updated.",
      data: updatedComment,
    });
  } catch (error) {
     return next(error);
  }
};

export const deleteComment = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
) => {
  try {
    const userId = req.user?.id;
    const commentId = pathParam(req, "commentId");

    if (!/^[0-9a-fA-F]{24}$/.test(commentId)) {
      return res.status(400).json({ status: "error", message: "Invalid commentId format" });
    }

    if (!userId) throw new AuthError("Unauthorized: Not a user");

  
    const comment = await prisma.blogComment.findFirst({
      where: {
        id: commentId,
        userId,
        isDeleted: false,
      },
    });

    if (!comment) {
      throw new NotFoundError("Comment not found or permission denied");
    }


    await prisma.blogComment.update({
      where: { id: commentId },
      data: {
        isDeleted: true,
        deletedAt: new Date(),
      },
    });

    await req.logger?.logUserAction("Deleted comment", userId, {
      commentId,
      blogId: comment.blogId,
    });

    return res.json({
      success: true,
      message: "Comment deleted.",
    });
  } catch (error) {
     return next(error);
  }
};
const formatBlogResponse = (blog: any) => {
  const { likes: _likes, ...rest } = withCleanContent(blog);
  return {
    ...rest,
    // Row 379: the response is narrowed through the same view the read asked
    // for, so a row that arrives wider than the select cannot widen the page.
    author: pickBlogAuthor(blog.author),
    likesCount: blog._count?.likes ?? blog.likes?.length ?? 0,
    // Row 375: the list selects at most three comments, so its length is not the
    // count. `_count` is, and the UI already prefers it when it is sent.
    commentsCount: blog._count?.comments ?? blog.comments?.length ?? 0,
    comments: blog.comments
      ? maskDeletedAuthors(publicCommentAuthors(blog.comments))
      : blog.comments,
  };
};

export const getAllPublishedBlogs = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
) => {
  try {
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.max(1, Math.min(parseInt(req.query.limit as string) || 20, 100));

    const blogs = await prisma.blog.findMany({
      where: {
        status: BlogStatus.Accepted,
        isDeleted: false,
        // A deleted or retired seller's posts stop serving: the page would
        // otherwise keep their name and shop avatar in public.
        author: { isDeleted: false },
      },
      skip: (page - 1) * limit,
      take: limit + 1,
      include: {
        // Row 379: the byline comes from the shared view, so a column added to
        // one public read cannot reach the API without the other one and the
        // constant changing with it.
        author: { select: blogAuthorSelect() },
        // Row 376: the list needs how many people liked a post, not who they
        // are. Selecting the relation handed every liker's account id and name
        // to an anonymous visitor. Row 375: the card prints a comment count, and
        // the three comments below are only what it renders, so the total comes
        // from the relation's own count under the same filter.
        _count: {
          select: { likes: true, comments: { where: { isDeleted: false } } },
        },
        comments: {
          where: { isDeleted: false },
          select: {
            id: true,
            content: true,
            createdAt: true,
            // Row 439: the commenter's account id is not served on a public read.
            // This card has never rendered an avatar, so it asks for less than the
            // two wider reads and keeps its own select rather than widening them.
            user: {
              select: {
                name: true,
                isDeleted: true,
              },
            },
          },
          orderBy: { createdAt: "desc" },
          take: 3, 
        },
      },
      orderBy: { createdAt: "desc" },
    });

    const hasMore = blogs.length > limit;
    if (hasMore) blogs.pop();

    return res.json({
      success: true,
      data: blogs.map(formatBlogResponse),
      page,
      limit,
      hasMore,
    });
  } catch (error) {
     return next(error);
  }
};

// Row 377. One page of comments, the same shape the detail payload serves, so
// the page that loads more and the page that arrives first agree on the fields.
export const COMMENT_PAGE_SIZE = 10;
export const MAX_COMMENT_PAGE_SIZE = 50;

// Row 439: the public comment author, and nothing that identifies the account.
//
// A name is public by design and is not unique; an account id is a join key, so it
// ties a commenter to every post they comment on, and to any other surface that
// ships the same id. The mask needs isDeleted, and both wider reads already serve
// the avatar beside the name. The detail read and the comment page are one shape,
// so they ask for it here once instead of twice.
const PUBLIC_COMMENT_AUTHOR_SELECT = {
  name: true,
  isDeleted: true,
  avatar: { select: { url: true } },
} as const;

/**
 * A comment row with its author's account id removed, if it carries one.
 *
 * Row 439, and the same belt-and-braces row 376 used for likers: the select above
 * is what a real database answers with, and this is what stops a row that arrives
 * wider - a hand-built fixture, a future include, a caller passing its own row -
 * from widening the page.
 */
const publicCommentAuthor = (comment: any) => {
  if (!comment?.user) return comment;
  const { id: _accountId, ...author } = comment.user;
  // The avatar row carries its own userId (images.userId), and for a commenter's
  // own avatar that is the same account id - so a patch that only names
  // user.id leaves the id in the payload as user.avatar.userId. The select asks
  // for the url and nothing else; this is the same belt-and-braces for a row
  // that arrives wider.
  if (author.avatar && typeof author.avatar === "object") {
    const { userId: _avatarOwnerId, ...avatar } = author.avatar;
    return { ...comment, user: { ...author, avatar } };
  }
  return { ...comment, user: author };
};

const publicCommentAuthors = (comments: any[]) => comments.map(publicCommentAuthor);

const blogDetailInclude = {
  // Row 375: the detail's meta line prints a count too, and its comment list is
  // not the whole set once it is paged, so the total rides with the row.
  // Row 376: and the likes are a count here as well, never the people.
  _count: {
    select: { likes: true, comments: { where: { isDeleted: false } } },
  },
  // Row 379: the byline comes from the same view the list read uses, so the
  // blocked flag and the shop avatar are one definition and a column added to
  // one public read cannot reach the API without the other.
  author: { select: blogAuthorSelect() },
  comments: {
    where: { isDeleted: false },
    select: {
      id: true,
      content: true,
      createdAt: true,
      user: { select: PUBLIC_COMMENT_AUTHOR_SELECT },
    },
    orderBy: { createdAt: "desc" },
    // Row 377: the first page only. The payload used to carry every comment on
    // the post, which for a busy post is hundreds of rows on every page load,
    // and there was no endpoint to ask for more because there was no endpoint.
    take: COMMENT_PAGE_SIZE,
  },
} satisfies Prisma.BlogInclude;

// Seller: open one of their own blogs in any status, so Pending and Rejected posts can be edited.
export const getMyBlogById = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
) => {
  try {
    const blogId = pathParam(req, "blogId");
    const sellerId = req.seller?.id;

    if (!sellerId) throw new AuthError("Unauthorized: Not a seller");
    if (!/^[0-9a-fA-F]{24}$/.test(blogId)) {
      return res.status(400).json({ status: "error", message: "Invalid blogId format" });
    }

    const blog = await prisma.blog.findFirst({
      where: { id: blogId, authorId: sellerId, isDeleted: false },
      include: blogDetailInclude,
    });
    if (!blog) throw new NotFoundError("Blog not found.");

    return res.json({
      success: true,
      data: formatBlogResponse(blog),
    });
  } catch (error) {
    return next(error);
  }
};

const commentPageSelect = {
  id: true,
  content: true,
  createdAt: true,
  // Row 439: the same author shape as the detail read, from one constant.
  user: { select: PUBLIC_COMMENT_AUTHOR_SELECT },
} satisfies Prisma.BlogCommentSelect;

// The detail page used to receive every comment in one payload and had no way
// to ask for another page, because there was no endpoint to ask. This serves
// one page at a time under the same isDeleted:false filter the payload uses.
export const getBlogComments = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
) => {
  try {
    const blogId = pathParam(req, "blogId");

    if (!/^[0-9a-fA-F]{24}$/.test(blogId)) {
      return res.status(400).json({ status: "error", message: "Invalid blogId format" });
    }

    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const limit = Math.max(
      1,
      Math.min(parseInt(req.query.limit as string) || COMMENT_PAGE_SIZE, MAX_COMMENT_PAGE_SIZE)
    );

    // The post has to be visible for its comments to be: same gate as the
    // detail read, so comments on a post nobody may see are not served here.
    const blog = await prisma.blog.findFirst({
      where: {
        id: blogId,
        status: BlogStatus.Accepted,
        isDeleted: false,
        author: { isDeleted: false },
      },
      select: { id: true },
    });
    if (!blog) throw new NotFoundError("Blog not found.");

    // One filter for the page, the total and the next-page flag. Three separate
    // spellings of "not deleted" is how a total ends up counting comments the
    // page will never show.
    const where = { blogId, isDeleted: false };

    const [rows, total] = await Promise.all([
      prisma.blogComment.findMany({
        where,
        select: commentPageSelect,
        orderBy: { createdAt: "desc" },
        skip: (page - 1) * limit,
        take: limit + 1,
      }),
      prisma.blogComment.count({ where }),
    ]);

    const hasMore = rows.length > limit;
    if (hasMore) rows.pop();

    return res.json({
      success: true,
      data: maskDeletedAuthors(publicCommentAuthors(rows)),
      page,
      limit,
      hasMore,
      total,
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * Row 439: which comments on this post are the caller's own.
 *
 * The public reads no longer carry a commenter's account id, so a signed-in reader
 * cannot work out ownership by comparing ids it is never sent. This answers the
 * question directly and answers nothing else: the ids of the caller's own comments
 * on this post, which the page is already reading, so nothing new is disclosed and
 * the public route above stays public. Signed out, the page sends no request at all.
 */
export const getMyCommentIds = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
) => {
  try {
    const blogId = pathParam(req, "blogId");

    if (!/^[0-9a-fA-F]{24}$/.test(blogId)) {
      return res.status(400).json({ status: "error", message: "Invalid blogId format" });
    }

    const userId = req.user?.id;
    if (!userId) {
      return res.status(401).json({ message: "Unauthorized ! Token Missing." });
    }

    // Ids only, and only of comments the page will show: a deleted comment is not
    // rendered, so its id would be an entry in a set nothing on the page matches.
    const rows = await prisma.blogComment.findMany({
      where: { blogId, userId, isDeleted: false },
      select: { id: true },
    });

    return res.json({ success: true, commentIds: rows.map((row) => row.id) });
  } catch (error) {
    return next(error);
  }
};

export const getBlogById = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
) => {
  try {
    const blogId = pathParam(req, "blogId");

    if (!/^[0-9a-fA-F]{24}$/.test(blogId)) {
      return res.status(400).json({ status: "error", message: "Invalid blogId format" });
    }

    const blog = await prisma.blog.findFirst({
      where: {
        id: blogId,
        status: BlogStatus.Accepted,
        isDeleted: false,
        author: { isDeleted: false },
      },
      include: blogDetailInclude,
    });

    if (!blog) throw new NotFoundError("Blog not found.");

    return res.json({
      success: true,
      data: formatBlogResponse(blog),
    });
  } catch (error) {
     return next(error);
  }
};

export const addComment = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
) => {
  try {
    const userId = req.user?.id;
    const blogId = pathParam(req, "blogId");
    const { content } = req.body;

    if (!userId) throw new AuthError("Unauthorized: Not a user");
    if (!OBJECT_ID.test(blogId)) throw new BadRequestError("Invalid blogId format");
    if (typeof content !== "string" || !content.trim()) {
      throw new BadRequestError("Content is required");
    }
    if (content.length > MAX_COMMENT_LENGTH) {
      throw new BadRequestError(`Comment is too long (max ${MAX_COMMENT_LENGTH} characters)`);
    }

    const blog = await prisma.blog.findFirst({
      where: { id: blogId, status: BlogStatus.Accepted, isDeleted: false },
    });
    if (!blog) throw new NotFoundError("Blog not found.");

    const comment = await prisma.blogComment.create({
      data: {
        content,
        blog: { connect: { id: blogId } },
        user: { connect: { id: userId } },
      },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            avatar: {
              select: {
                url: true,
              },
            },
          },
        },
      },
    });

    await req.logger?.logUserAction("Commented on blog", userId, {
      blogId,
      commentId: comment.id,
    });

    return res.status(201).json({
      success: true,
      message: "Comment added.",
      data: comment,
    });
  } catch (error) {
     return next(error);
  }
};

export const toggleLike = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
) => {
  try {
    const userId = req.user?.id;
    const blogId = pathParam(req, "blogId");

    if (!userId) throw new AuthError("Unauthorized: Not a user");
    if (!OBJECT_ID.test(blogId)) throw new BadRequestError("Invalid blogId format");

    const blog = await prisma.blog.findFirst({
      where: { id: blogId, status: BlogStatus.Accepted, isDeleted: false },
    });
    if (!blog) throw new NotFoundError("Blog not found.");

    const existingLike = await prisma.blogLike.findUnique({
      where: { blogId_userId: { blogId, userId } },
    });

    if (existingLike) {
      try {
        await prisma.blogLike.delete({ where: { id: existingLike.id } });
      } catch (error: any) {
        // A parallel request already removed it; the end state is the same.
        if (error?.code !== "P2025") throw error;
      }
      await req.logger?.logUserAction("Unliked blog", userId, { blogId });
      return res.json({
        success: true,
        message: "Blog unliked.",
        liked: false,
      });
    }

    try {
      await prisma.blogLike.create({
        data: {
          blog: { connect: { id: blogId } },
          user: { connect: { id: userId } },
        },
      });
    } catch (error: any) {
      // A parallel request already liked it; the end state is the same.
      if (error?.code !== "P2002") throw error;
      return res.json({
        success: true,
        message: "Blog liked.",
        liked: true,
      });
    }

    await req.logger?.logUserAction("Liked blog", userId, { blogId });

    return res.status(201).json({
      success: true,
      message: "Blog liked.",
      liked: true,
    });
  } catch (error) {
     return next(error);
  }
};

// Row 376: the public post payload no longer carries the people who liked it, so
// the caller's own like state is read here, where the session is the only
// identity involved. A signed-out visitor is refused rather than told "not
// liked", which the server would be guessing.
export const getMyLike = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
) => {
  try {
    const userId = req.user?.id;
    const blogId = pathParam(req, "blogId");

    if (!userId) throw new AuthError("Unauthorized: Not a user");
    if (!OBJECT_ID.test(blogId)) throw new BadRequestError("Invalid blogId format");

    const blog = await prisma.blog.findFirst({
      where: { id: blogId, status: BlogStatus.Accepted, isDeleted: false },
      select: { id: true },
    });
    if (!blog) throw new NotFoundError("Blog not found.");

    const [like, likesCount] = await Promise.all([
      prisma.blogLike.findUnique({
        where: { blogId_userId: { blogId, userId } },
        select: { id: true },
      }),
      prisma.blogLike.count({ where: { blogId } }),
    ]);

    return res.json({ success: true, liked: Boolean(like), likesCount });
  } catch (error) {
    return next(error);
  }
};

export const reportComment = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
) => {
  try {
    const userId = req.user?.id;
    const commentId = pathParam(req, "commentId");
    const { reason, description } = req.body;

    if (!userId) throw new AuthError("Unauthorized: Not a user");
    if (!reason) throw new BadRequestError("Reason is required");
    if (typeof reason !== "string" || reason.length > 200) {
      throw new BadRequestError("Reason isn't valid");
    }
    if (description !== undefined && description !== null && (typeof description !== "string" || description.length > 2000)) {
      throw new BadRequestError("Description isn't valid");
    }
    if (!OBJECT_ID.test(commentId)) throw new BadRequestError("Invalid commentId format");

    const comment = await prisma.blogComment.findUnique({
      where: { id: commentId, isDeleted: false },
    });
    if (!comment) throw new NotFoundError("Comment not found");

   
    const existingReport = await prisma.blogCommentReport.findUnique({
      where: { commentId_reporterId: { commentId, reporterId: userId } },
    });
    if (existingReport) {
      throw new BadRequestError("You have already reported this comment");
    }

    let report;
    try {
      report = await prisma.blogCommentReport.create({
        data: {
          commentId,
          reporterId: userId,
          reason,
          description,
        },
      });
    } catch (error: any) {
      // A parallel request from the same user got there first.
      if (error?.code === "P2002") {
        throw new BadRequestError("You have already reported this comment");
      }
      throw error;
    }

    await req.logger?.logUserAction("Reported comment", userId, {
      commentId,
      reportId: report.id,
    });

    return res.status(201).json({
      success: true,
      message: "Comment reported successfully",
      data: report,
    });
  } catch (error) {
     return next(error);
  }
};

// Admin functions for managing reports
export const getCommentReports = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
) => {
  try {
    if (req.role !== UserRole.admin) {
      throw new ForbiddenError("Access denied");
    }

    const { status } = req.query;
    const where: any = {};
    if (status && ["PENDING", "REVIEWED", "DISMISSED"].includes(status as string)) {
      where.status = status;
    }

    const reports = await prisma.blogCommentReport.findMany({
      where,
      include: {
        comment: {
          include: {
            user: {
              select: { id: true, name: true, email: true },
            },
            blog: {
              select: { id: true, title: true },
            },
          },
        },
        reporter: {
          select: { id: true, name: true, email: true },
        },
        reviewer: {
          select: { id: true, name: true, email: true },
        },
      },
      orderBy: { createdAt: "desc" },
    });

    return res.json({
      success: true,
      data: reports,
    });
  } catch (error) {
     return next(error);
  }
};

export const reviewCommentReport = async (
  req: AuthRequest,
  res: Response,
  next: NextFunction
) => {
  try {
    if (req.role !== UserRole.admin) {
      throw new ForbiddenError("Access denied");
    }

    const reportId = pathParam(req, "reportId");
    const { action, deleteComment } = req.body; 
    const adminId = req.user?.id;

    if (!adminId) throw new AuthError("Unauthorized: Admin ID not found");
    if (!OBJECT_ID.test(reportId)) throw new BadRequestError("Invalid reportId format");
    if (!["REVIEWED", "DISMISSED"].includes(action)) {
      throw new BadRequestError("Invalid action");
    }

    const report = await prisma.blogCommentReport.findUnique({
      where: { id: reportId },
      include: { comment: true },
    });
    if (!report) throw new NotFoundError("Report not found");

    // Row 381: only a report that is still waiting is decidable. Dismissing one
    // was not final - a second pass over the queue could flip it to REVIEWED with
    // `deleteComment`, and the comment the first pass cleared was deleted, with
    // the response saying it worked. `deleteCommentByAdmin` settles a comment's
    // open reports too, so this is reachable by working the queue in either order.
    //
    // The claim is the update itself, filtered on the state it expects: a read
    // followed by an unconditional write would leave the same window between two
    // admins working the queue at once.
    const claimed = await prisma.blogCommentReport.updateMany({
      where: { id: reportId, status: "PENDING" },
      data: {
        status: action,
        reviewedBy: adminId,
        reviewedAt: new Date(),
      },
    });

    if (claimed.count === 0) {
      // Answer with the state it is actually in, so the queue can say why.
      const settled = await prisma.blogCommentReport.findUnique({
        where: { id: reportId },
        select: { status: true },
      });
      if (!settled) throw new NotFoundError("Report not found");

      return res.status(409).json({
        success: false,
        message: `This report is already ${settled.status.toLowerCase()}.`,
        status: settled.status,
      });
    }

    if (deleteComment && action === "REVIEWED") {
      await prisma.blogComment.update({
        where: { id: report.commentId },
        data: {
          isDeleted: true,
          deletedAt: new Date(),
        },
      });
    }

    await req.logger?.logUserAction(
      `${action.toLowerCase()} comment report`,
      adminId,
      { reportId, commentId: report.commentId, deleteComment }
    );

    return res.json({
      success: true,
      message: `Report ${action.toLowerCase()} successfully`,
    });
  } catch (error) {
     return next(error);
  }
};

// Row 380: a blog image is recorded against the seller's shop, it goes into a
// folder this service chose, and it can be removed again. Before this, every
// blog image was owned by nobody: no row said who uploaded it, the folder came
// from the request body, and nothing could ever clean it up, so the ImageKit
// bill only grew. This is the class PR 152 fixed for product images.
//
// The folder is derived from the shop rather than taken from the caller. The
// body's `folder` is still accepted so an older client does not break, and it is
// ignored: a caller that chooses where its own files land is a caller that can
// write into another shop's folder.
const blogImageFolder = (shopId: string) => `/blogs/${shopId}`;

export const uploadBlogImage = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const { file, fileName } = req.body;
    const sellerId = req.seller?.id;
    const shopId = req.seller?.shop?.id;

    if (!sellerId) {
      throw new AuthError("Unauthorized: Not a seller");
    }

    // A file with no shop behind it has no owner and could never be deleted by
    // anyone, so it is not accepted in the first place.
    if (!shopId) {
      return res.status(403).json({
        success: false,
        message: "Only a seller with a shop can upload blog images.",
      });
    }

    if (!file || !fileName) {
      return res
        .status(400)
        .json({ success: false, message: "Missing required fields." });
    }

    if (typeof file !== "string" || typeof fileName !== "string") {
      return res
        .status(400)
        .json({ success: false, message: "Missing required fields." });
    }

    if (!isValidImageBase64(file)) {
      return res
        .status(400)
        .json({ success: false, message: "The file is not a valid image." });
    }

    const sanitizedFileName = fileName.replace(/[^a-zA-Z0-9.\-_]/g, "_").replace(/\.[^.]+$/, "") + ".webp";

    const uploadResponse = await imagekit.upload({
      file,
      fileName: sanitizedFileName,
      folder: blogImageFolder(shopId),
    });

    // The file is on the CDN from here. A failure to record it would leave
    // exactly the unowned upload this row is about, so the file is removed
    // before the request fails.
    try {
      await prisma.images.create({
        data: {
          file_id: uploadResponse.fileId,
          url: uploadResponse.url,
          shopId,
        },
      });
    } catch (error) {
      try {
        await imagekit.deleteFile(uploadResponse.fileId);
      } catch (cleanupError) {
        console.error(
          `Could not remove an unrecorded blog image (${uploadResponse.fileId}) of shop ${shopId}; it needs removing by hand.`,
          cleanupError
        );
      }
      throw error;
    }

    return res.status(201).json({
      success: true,
      fileId: uploadResponse.fileId,
      url: uploadResponse.url,
    });
  } catch (error) {
    console.error("Image Upload Failed:", error);
    return next(error);
  }
};

// Remove a blog image the caller's shop uploaded. The row is what makes this
// possible at all, and it is also what makes the refusal possible: a file this
// shop does not own is not this request's to delete, and a file nobody recorded
// is not something a caller can claim.
export const deleteBlogImage = async (
  req: any,
  res: Response,
  next: NextFunction
) => {
  try {
    const sellerId = req.seller?.id;
    const shopId = req.seller?.shop?.id;
    const fileId = pathParam(req, "fileId");

    if (!sellerId) {
      throw new AuthError("Unauthorized: Not a seller");
    }
    if (!shopId) {
      return res.status(403).json({
        success: false,
        message: "Only a seller with a shop can delete blog images.",
      });
    }
    if (!fileId) {
      return res
        .status(400)
        .json({ success: false, message: "fileId is required." });
    }

    const images = await prisma.images.findMany({
      where: { file_id: fileId },
      include: { products: { select: { shopId: true, isDeleted: true } } },
    });

    if (images.length === 0) {
      return res.status(404).json({ success: false, message: "Image not found." });
    }

    // Every row for the file must belong to this shop. A row another shop wrote
    // for the same file is not this shop's permission to delete it.
    const owned = images.every(
      (image: any) => (image.products?.shopId ?? image.shopId) === shopId
    );
    if (!owned) {
      return res.status(403).json({ success: false, message: "Forbidden" });
    }

    // A live product still shows this file: deleting it would leave that product
    // page with a broken image.
    const stillInUse = images.some(
      (image: any) => image.products != null && !image.products.isDeleted
    );
    if (stillInUse) {
      return res.status(409).json({
        success: false,
        message: "This image is still used by a live product. Remove it from the product first.",
      });
    }

    // A published post wearing this file as its cover would be left showing a
    // broken image. The post's inline images are not checked: they are a string
    // search over every post's content and this row's scope is ownership.
    const asCover = await prisma.blog.findFirst({
      where: { coverImage: images[0].url, isDeleted: false },
      select: { id: true },
    });
    if (asCover) {
      return res.status(409).json({
        success: false,
        message: "This image is the cover of a live post. Change the post's cover first.",
      });
    }

    await imagekit.deleteFile(fileId);

    // Only this shop's rows go: another shop's record of the same file id is not
    // this request's to delete.
    await prisma.images.deleteMany({
      where: {
        file_id: fileId,
        OR: [{ shopId }, { products: { shopId } }],
      },
    });

    return res.json({ success: true, message: "Image removed." });
  } catch (error) {
    return next(error);
  }
};
