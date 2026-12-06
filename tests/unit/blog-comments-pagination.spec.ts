// Row 377. The detail payload used to carry every comment on a post and there
// was no endpoint to ask for more, so the page could only ever show what one
// response happened to include. This serves one page at a time.
//
// What this proves: the page is the page the request asked for (skip and take
// follow page and limit, and the cap holds), the next-page flag comes from one
// extra row rather than from the page size, the total is counted under the same
// filter the page uses, a post a reader cannot see serves no comments, a deleted
// account is not named in the page, and the detail payload reports the filtered
// total rather than the number of comments it happened to include.
// What it does not prove: that Postgres returns rows in the same order or that
// the index on (blogId, isDeleted, createdAt) exists - the database is the
// double here - nor that the page's Load more control calls this route.
jest.mock("@packages/libs/imagekit", () => ({
  imagekit: { upload: jest.fn(), deleteFile: jest.fn() },
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    blog: { findFirst: jest.fn() },
    blogComment: { findMany: jest.fn(), count: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import {
  getBlogComments,
  getBlogById,
  COMMENT_PAGE_SIZE,
  MAX_COMMENT_PAGE_SIZE,
} from "../../apps/blog-service/src/controllers/blog";

const db = prisma as any;

// 24 hex characters: the handler rejects anything else before it reads.
const blogId = "a".repeat(24);

const comment = (id: string, deleted = false) => ({
  id,
  content: `comment ${id}`,
  createdAt: new Date("2026-12-01T10:00:00Z"),
  user: {
    id: `user-${id}`,
    name: `Name ${id}`,
    isDeleted: deleted,
    avatar: { url: `https://img/${id}.webp` },
  },
});

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
  db.blog.findFirst.mockResolvedValue({ id: blogId });
  db.blogComment.findMany.mockResolvedValue([]);
  db.blogComment.count.mockResolvedValue(0);
});

it("serves the page the request asks for", async () => {
  db.blogComment.findMany.mockResolvedValue([comment("a"), comment("b")]);
  db.blogComment.count.mockResolvedValue(2);
  const res = makeRes();

  await getBlogComments(
    { params: { blogId }, query: { page: "2", limit: "5" } } as any,
    res,
    jest.fn(),
  );

  expect(db.blogComment.findMany).toHaveBeenCalledWith(
    expect.objectContaining({ skip: 5, take: 6, orderBy: { createdAt: "desc" } }),
  );
  expect(res.json).toHaveBeenCalledWith(
    expect.objectContaining({ success: true, page: 2, limit: 5, hasMore: false, total: 2 }),
  );
});

it("caps the page size instead of trusting the caller", async () => {
  const res = makeRes();

  await getBlogComments(
    { params: { blogId }, query: { limit: "5000" } } as any,
    res,
    jest.fn(),
  );

  expect(db.blogComment.findMany).toHaveBeenCalledWith(
    expect.objectContaining({ take: MAX_COMMENT_PAGE_SIZE + 1 }),
  );
});

it("reports another page from one extra row, and hands back only the page", async () => {
  const rows = Array.from({ length: COMMENT_PAGE_SIZE + 1 }, (_, i) => comment(`c${i}`));
  db.blogComment.findMany.mockResolvedValue(rows);
  db.blogComment.count.mockResolvedValue(40);
  const res = makeRes();

  await getBlogComments({ params: { blogId }, query: {} } as any, res, jest.fn());

  const body = res.json.mock.calls[0][0];
  expect(body.hasMore).toBe(true);
  expect(body.data).toHaveLength(COMMENT_PAGE_SIZE);
  expect(body.total).toBe(40);
});

it("counts the total under the same filter the page uses", async () => {
  const res = makeRes();

  await getBlogComments({ params: { blogId }, query: {} } as any, res, jest.fn());

  const pageWhere = db.blogComment.findMany.mock.calls[0][0].where;
  const countWhere = db.blogComment.count.mock.calls[0][0].where;
  expect(pageWhere).toEqual({ blogId, isDeleted: false });
  // Same object, not a second spelling of "not deleted": a total that counts
  // rows the page will never show is the bug this is guarding.
  expect(countWhere).toEqual(pageWhere);
});

it("serves no comments for a post the reader cannot see", async () => {
  db.blog.findFirst.mockResolvedValue(null);
  const res = makeRes();
  const next = jest.fn();

  await getBlogComments({ params: { blogId }, query: {} } as any, res, next);

  // The handler raises the same NotFoundError the detail read raises and lets
  // the shared error handler turn it into the 404, so both reads answer alike.
  expect(next.mock.calls[0][0].statusCode).toBe(404);
  expect(res.json).not.toHaveBeenCalled();
  expect(db.blogComment.findMany).not.toHaveBeenCalled();
  expect(db.blogComment.count).not.toHaveBeenCalled();
});

it("does not name a deleted account in the page", async () => {
  db.blogComment.findMany.mockResolvedValue([comment("a", true), comment("b")]);
  db.blogComment.count.mockResolvedValue(2);
  const res = makeRes();

  await getBlogComments({ params: { blogId }, query: {} } as any, res, jest.fn());

  const body = res.json.mock.calls[0][0];
  expect(body.data[0].user.name).toBe("Deleted user");
  expect(body.data[0].user.avatar).toBeNull();
  expect(body.data[1].user.name).toBe("Name b");
});

it("reports the filtered total on the detail payload, not the size of the first page", async () => {
  db.blog.findFirst.mockResolvedValue({
    id: blogId,
    title: "A post",
    content: "<p>body</p>",
    author: { id: "seller-1", name: "Seller", isBlocked: false, shop: null },
    comments: [comment("a"), comment("b"), comment("c")],
    _count: { likes: 2, comments: 12 },
  });
  const res = makeRes();

  await getBlogById({ params: { blogId } } as any, res, jest.fn());

  const body = res.json.mock.calls[0][0];
  expect(body.data.comments).toHaveLength(3);
  expect(body.data.commentsCount).toBe(12);
});
