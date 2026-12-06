// Row 379. The public blog reads inlined their own author select and never used
// the shared byline view, so the constant and the endpoints could drift - and
// they had: the endpoint carried `isBlocked` (row 354's flag) and the view did
// not, which means adopting the view as it stood would have dropped the flag the
// page uses to say a shop is no longer active.
//
// What this proves: both public reads ask for the shared view, the response is
// narrowed through the same view, and the flag the page needs survives. What it
// does not prove: that Prisma returns exactly the keys the view names - the double
// is the read here, and the key-set assertion is on what the handler asks for and
// what it answers with.
jest.mock("@packages/libs/imagekit", () => ({ imagekit: { upload: jest.fn() } }));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    blog: { findMany: jest.fn(), findFirst: jest.fn() },
  },
}));

import { readFileSync } from "node:fs";
import { join } from "node:path";
import prisma from "@packages/libs/prisma";
import { BLOG_AUTHOR_VIEW, blogAuthorSelect } from "@packages/libs/user-view";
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

// Wider than the view on purpose: the endpoint's own select would not return
// these, and the response must not pass them on if it did.
const authorRow = {
  id: "seller-1",
  name: "Shop",
  email: "shop@example.com",
  password: "hash",
  tokenVersion: 3,
  isBlocked: true,
  shop: { id: "shop-1", address: "1 Main St", avatar: { url: "https://img/a.png", fileId: "f1" } },
};

const row = () => ({
  id: blogId,
  title: "A post",
  content: "<p>Body</p>",
  status: "Accepted",
  isDeleted: false,
  author: authorRow,
  _count: { likes: 1 },
  comments: [],
});

beforeEach(() => {
  jest.clearAllMocks();
  db.blog.findMany.mockResolvedValue([]);
  db.blog.findFirst.mockResolvedValue(null);
});

it("the byline view carries the blocked flag the page needs", () => {
  expect(Object.keys(BLOG_AUTHOR_VIEW)).toContain("isBlocked");
});

it("asks the public list for the shared byline view", async () => {
  db.blog.findMany.mockResolvedValue([row()]);
  const res = makeRes();

  await getAllPublishedBlogs({ query: {} } as any, res, jest.fn());

  expect(db.blog.findMany.mock.calls[0][0].include.author.select).toEqual(
    blogAuthorSelect(),
  );
});

it("asks the public detail for the shared byline view", async () => {
  db.blog.findFirst.mockResolvedValue(row());
  const res = makeRes();

  await getBlogById({ params: { blogId } } as any, res, jest.fn());

  expect(db.blog.findFirst.mock.calls[0][0].include.author.select).toEqual(
    blogAuthorSelect(),
  );
});

it("answers with the byline narrowed to the view, and keeps the flag", async () => {
  db.blog.findFirst.mockResolvedValue(row());
  const res = makeRes();

  await getBlogById({ params: { blogId } } as any, res, jest.fn());

  const author = res.json.mock.calls[0][0].data.author;
  expect(author.isBlocked).toBe(true);
  expect(author.shop.avatar.url).toBe("https://img/a.png");
  const serialized = JSON.stringify(author);
  expect(serialized).not.toContain("password");
  expect(serialized).not.toContain("tokenVersion");
  expect(serialized).not.toContain("shop@example.com");
  expect(serialized).not.toContain("1 Main St");
});

// The shape assertions above pass against an inline copy of the same shape, so
// they pin what the reads ask for but not where it comes from. Row 379's harm is
// the provenance - a constant nobody imports cannot drift with the endpoint, and
// two inline selects can - so this reads the controller the way the route-guard
// checker reads the route table. It fails if either read goes back to an inline
// author select.
it("both public reads ask for the byline through the shared helper", () => {
  const source = readFileSync(
    join(__dirname, "../../apps/blog-service/src/controllers/blog.ts"),
    "utf8",
  );
  const uses = source.match(/author: \{ select: blogAuthorSelect\(\) \}/g) ?? [];
  expect(uses).toHaveLength(2);
  expect(source).not.toMatch(/author: \{\s*select: \{\s*id: true,\s*name: true,\s*isBlocked/);
});
