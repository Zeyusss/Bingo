// Row 376. The public list and detail used to select the likes relation whole,
// with each liker's account id and name, on routes anyone can call. The count is
// what those pages need, so the reads ask for `_count` instead, and the formatter
// drops the relation even when a row arrives carrying it.
//
// What this proves: the queries the handlers send do not select liker rows, and
// the JSON they answer with contains no liker id or name even when the row it was
// handed does. What it does not prove: that a real database returns what the
// double here returns - the double is the thing standing in for Prisma, so this is
// a test of the handler's select and its response shape, not of the query planner.
jest.mock("@packages/libs/imagekit", () => ({ imagekit: { upload: jest.fn() } }));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    blog: { findMany: jest.fn(), findFirst: jest.fn() },
    blogLike: { findUnique: jest.fn(), count: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import {
  getAllPublishedBlogs,
  getBlogById,
  getMyLike,
} from "../../apps/blog-service/src/controllers/blog";

const db = prisma as any;
const blogId = "64b7f0f0f0f0f0f0f0f0f0f0";
const likerId = "64b7f0f0f0f0f0f0f0f0f00aa";
const likerName = "Liker McNameface";

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

// A row shaped the way the old include returned it: the relation present, with a
// named account in it, next to the count the new select asks for. The formatter
// has to answer without the people even though the double handed them over.
const blogRow = (overrides: Record<string, unknown> = {}) => ({
  id: blogId,
  title: "A post",
  content: "<p>Body</p>",
  status: "Accepted",
  isDeleted: false,
  author: { id: "seller-1", name: "Shop", shop: { avatar: { url: "https://img/avatar.png" } } },
  likes: [{ id: "like-1", user: { id: likerId, name: likerName } }],
  _count: { likes: 7 },
  comments: [],
  ...overrides,
});

beforeEach(() => {
  jest.clearAllMocks();
  db.blog.findMany.mockResolvedValue([]);
  db.blog.findFirst.mockResolvedValue(null);
  db.blogLike.findUnique.mockResolvedValue(null);
  db.blogLike.count.mockResolvedValue(0);
});

it("asks the public list for a like count, not for the likers", async () => {
  db.blog.findMany.mockResolvedValue([blogRow()]);
  const res = makeRes();

  await getAllPublishedBlogs({ query: {} } as any, res, jest.fn());

  const include = db.blog.findMany.mock.calls[0][0].include;
  expect(include).not.toHaveProperty("likes");
  expect(include._count).toEqual({ select: { likes: true } });

  const body = res.json.mock.calls[0][0];
  expect(body.data[0].likesCount).toBe(7);
  expect(body.data[0]).not.toHaveProperty("likes");
});

it("answers the public list with no liker id or name in the payload", async () => {
  db.blog.findMany.mockResolvedValue([blogRow()]);
  const res = makeRes();

  await getAllPublishedBlogs({ query: {} } as any, res, jest.fn());

  const serialized = JSON.stringify(res.json.mock.calls[0][0]);
  expect(serialized).not.toContain(likerName);
  expect(serialized).not.toContain(likerId);
});

it("asks the public detail for a like count, not for the likers", async () => {
  db.blog.findFirst.mockResolvedValue(blogRow());
  const res = makeRes();

  await getBlogById({ params: { blogId } } as any, res, jest.fn());

  const include = db.blog.findFirst.mock.calls[0][0].include;
  expect(include).not.toHaveProperty("likes");
  expect(include._count).toEqual({ select: { likes: true } });

  const serialized = JSON.stringify(res.json.mock.calls[0][0]);
  expect(res.json.mock.calls[0][0].data.likesCount).toBe(7);
  expect(serialized).not.toContain(likerName);
  expect(serialized).not.toContain(likerId);
});

it("reads the caller's own like state, not somebody else's", async () => {
  db.blog.findFirst.mockResolvedValue({ id: blogId });
  db.blogLike.findUnique.mockResolvedValue({ id: "like-1" });
  db.blogLike.count.mockResolvedValue(9);
  const res = makeRes();

  await getMyLike({ params: { blogId }, user: { id: "user-1" } } as any, res, jest.fn());

  expect(db.blogLike.findUnique).toHaveBeenCalledWith(
    expect.objectContaining({ where: { blogId_userId: { blogId, userId: "user-1" } } }),
  );
  expect(res.json).toHaveBeenCalledWith({ success: true, liked: true, likesCount: 9 });
});

it("reports not liked when the caller has no like row", async () => {
  db.blog.findFirst.mockResolvedValue({ id: blogId });
  db.blogLike.findUnique.mockResolvedValue(null);
  db.blogLike.count.mockResolvedValue(2);
  const res = makeRes();

  await getMyLike({ params: { blogId }, user: { id: "user-1" } } as any, res, jest.fn());

  expect(res.json).toHaveBeenCalledWith({ success: true, liked: false, likesCount: 2 });
});

it("refuses a caller with no session rather than guessing their like state", async () => {
  const next = jest.fn();
  const res = makeRes();

  await getMyLike({ params: { blogId } } as any, res, next);

  expect(next).toHaveBeenCalled();
  expect(res.json).not.toHaveBeenCalled();
  expect(db.blogLike.findUnique).not.toHaveBeenCalled();
});
