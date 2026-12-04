// An accepted blog post had no admin removal path and a comment could only go
// away through its author or a user report.
jest.mock("@packages/libs/imagekit", () => ({ imagekit: { upload: jest.fn() } }));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    blog: { findFirst: jest.fn(), update: jest.fn() },
    blogComment: { findFirst: jest.fn(), update: jest.fn() },
    blogCommentReport: { updateMany: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import {
  publishBlog,
  rejectBlog,
  deleteBlogByAdmin,
  deleteCommentByAdmin,
} from "../../apps/blog-service/src/controllers/blog";

const db = prisma as any;
const id = "64b7f0f0f0f0f0f0f0f0f0f0";
const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
  db.blog.update.mockResolvedValue({ id });
  db.blogComment.update.mockResolvedValue({ id });
  db.blogCommentReport.updateMany.mockResolvedValue({ count: 1 });
});

it("re-approves a rejected blog", async () => {
  db.blog.findFirst.mockResolvedValue({ id, status: "Rejected" });
  const res = makeRes();
  await publishBlog({ params: { blogId: id }, role: "admin", user: { id: "a1" } } as any, res, jest.fn());

  expect(db.blog.findFirst).toHaveBeenCalledWith(
    expect.objectContaining({ where: expect.objectContaining({ status: { in: ["Pending", "Rejected"] } }) }),
  );
  expect(db.blog.update).toHaveBeenCalledWith(
    expect.objectContaining({ data: expect.objectContaining({ status: "Accepted" }) }),
  );
});

it("takes a published blog down", async () => {
  db.blog.findFirst.mockResolvedValue({ id, status: "Accepted" });
  const res = makeRes();
  await rejectBlog({ params: { blogId: id }, role: "admin", user: { id: "a1" } } as any, res, jest.fn());

  expect(db.blog.update).toHaveBeenCalledWith(
    expect.objectContaining({ data: expect.objectContaining({ status: "Rejected" }) }),
  );
});

it("soft-deletes a blog an admin removes", async () => {
  db.blog.findFirst.mockResolvedValue({ id, status: "Accepted" });
  const res = makeRes();
  await deleteBlogByAdmin({ params: { blogId: id }, role: "admin", user: { id: "a1" } } as any, res, jest.fn());

  expect(db.blog.update).toHaveBeenCalledWith(
    expect.objectContaining({ data: expect.objectContaining({ isDeleted: true }) }),
  );
});

it("refuses a non-admin on the removal routes", async () => {
  const next = jest.fn();
  await deleteBlogByAdmin({ params: { blogId: id }, role: "seller" } as any, makeRes(), next);
  await deleteCommentByAdmin({ params: { commentId: id }, role: "user" } as any, makeRes(), next);

  expect(next).toHaveBeenCalledTimes(2);
  expect(db.blog.update).not.toHaveBeenCalled();
  expect(db.blogComment.update).not.toHaveBeenCalled();
});

it("deletes a comment an admin removes and settles its open reports", async () => {
  db.blogComment.findFirst.mockResolvedValue({ id, blogId: "b1" });
  const res = makeRes();
  await deleteCommentByAdmin({ params: { commentId: id }, role: "admin", user: { id: "a1" } } as any, res, jest.fn());

  expect(db.blogComment.update).toHaveBeenCalledWith(
    expect.objectContaining({ data: expect.objectContaining({ isDeleted: true }) }),
  );
  expect(db.blogCommentReport.updateMany).toHaveBeenCalledWith(
    expect.objectContaining({ where: { commentId: id, status: "PENDING" } }),
  );
});
