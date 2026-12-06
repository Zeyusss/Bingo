// Row 375. The list selected at most three comments and then printed their
// length as the post's comment count, so every post with more than three
// comments was labelled "3 comments" on the homepage card and the blog index.
//
// What this proves: the count the handlers answer with comes from the relation's
// own count, and the list asks for that count under the same "not deleted" filter
// it applies to the comments it shows. What it does not prove: that MongoDB
// counts the way the double says - the double is the count here.
jest.mock("@packages/libs/imagekit", () => ({ imagekit: { upload: jest.fn() } }));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    blog: { findMany: jest.fn(), findFirst: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import {
  getAllPublishedBlogs,
  getBlogById,
} from "../../apps/blog-service/src/controllers/blog";

const db = prisma as any;
const blogId = "64b7f0f0f0f0f0f0f0f0f0f0";

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const comment = (id: string) => ({
  id,
  content: "a comment",
  createdAt: new Date("2026-12-01T00:00:00Z"),
  user: { id: "user-1", name: "Someone", isDeleted: false },
});

const row = (commentTotal: number, shown: number) => ({
  id: blogId,
  title: "A post",
  content: "<p>Body</p>",
  status: "Accepted",
  isDeleted: false,
  author: { id: "seller-1", name: "Shop", shop: { avatar: { url: "https://img/a.png" } } },
  _count: { comments: commentTotal },
  comments: Array.from({ length: shown }, (_, i) => comment(`c${i}`)),
});

beforeEach(() => {
  jest.clearAllMocks();
  db.blog.findMany.mockResolvedValue([]);
  db.blog.findFirst.mockResolvedValue(null);
});

it("prints the post's total, not the three comments the list selected", async () => {
  db.blog.findMany.mockResolvedValue([row(4, 3)]);
  const res = makeRes();

  await getAllPublishedBlogs({ query: {} } as any, res, jest.fn());

  const body = res.json.mock.calls[0][0];
  expect(body.data[0].commentsCount).toBe(4);
  // The card still gets the three comments it renders; only the number changed.
  expect(body.data[0].comments).toHaveLength(3);
});

it("asks the list for a comment count under the same filter it shows", async () => {
  db.blog.findMany.mockResolvedValue([row(4, 3)]);
  const res = makeRes();

  await getAllPublishedBlogs({ query: {} } as any, res, jest.fn());

  const include = db.blog.findMany.mock.calls[0][0].include;
  expect(include._count.select.comments).toEqual({ where: { isDeleted: false } });
});

it("gives the detail the same total", async () => {
  db.blog.findFirst.mockResolvedValue(row(9, 2));
  const res = makeRes();

  await getBlogById({ params: { blogId } } as any, res, jest.fn());

  expect(res.json.mock.calls[0][0].data.commentsCount).toBe(9);
});

it("still reports zero for a post with no comments", async () => {
  db.blog.findMany.mockResolvedValue([row(0, 0)]);
  const res = makeRes();

  await getAllPublishedBlogs({ query: {} } as any, res, jest.fn());

  expect(res.json.mock.calls[0][0].data[0].commentsCount).toBe(0);
});
