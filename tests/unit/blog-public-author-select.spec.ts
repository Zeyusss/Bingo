// The public blog reads carry one new field on the author: isBlocked, which is
// what the page states the "no longer active" status from. Nothing else about
// the author is widened - the name and the shop avatar were all it carried.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { blog: { findMany: jest.fn(), findFirst: jest.fn() } },
}));
jest.mock("@packages/libs/imagekit", () => ({ imagekit: {} }));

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

const blogRow = {
  id: blogId,
  title: "T",
  content: "<p>x</p>",
  isDeleted: false,
  createdAt: new Date(),
  author: { id: "s1", name: "Seller", isBlocked: true, shop: { avatar: { url: "a.png" } } },
  likes: [],
  comments: [],
};

const authorSelect = {
  id: true,
  name: true,
  isBlocked: true,
  shop: { select: { avatar: { select: { url: true } } } },
};

beforeEach(() => jest.clearAllMocks());

it("the published list asks for the blocked flag and carries it to the page", async () => {
  db.blog.findMany.mockResolvedValue([blogRow]);
  const res = makeRes();
  await getAllPublishedBlogs({ query: {} } as any, res, jest.fn());

  expect(db.blog.findMany.mock.calls[0][0].include.author.select).toEqual(authorSelect);
  expect(res.json.mock.calls[0][0].data[0].author.isBlocked).toBe(true);
});

it("the detail read asks for the same field", async () => {
  db.blog.findFirst.mockResolvedValue(blogRow);
  const res = makeRes();
  await getBlogById({ params: { blogId } } as any, res, jest.fn());

  expect(db.blog.findFirst.mock.calls[0][0].include.author.select).toEqual(authorSelect);
  expect(res.json.mock.calls[0][0].data.author.isBlocked).toBe(true);
});
