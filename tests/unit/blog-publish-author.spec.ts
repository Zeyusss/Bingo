// Row 378. `publishBlog` never looked at the author, and both public reads
// require `author: { isDeleted: false }`. So an admin could publish a post whose
// seller is deleted, be told "Blog published successfully", and the post would
// appear to nobody. The moderation list showed no author state either, so nothing
// on the screen said why.
//
// What this proves: the publish refuses and writes nothing when the author is
// deleted, and the admin list asks for the author state it needs to flag.
// What it does not prove: that the public reads then serve the post - that is
// their own filter, asserted elsewhere.
jest.mock("@packages/libs/imagekit", () => ({ imagekit: { upload: jest.fn() } }));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    blog: { findFirst: jest.fn(), findMany: jest.fn(), update: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import { blogAdminAuthorSelect } from "@packages/libs/user-view";
import {
  publishBlog,
  getAllBlogsForAdmin,
} from "../../apps/blog-service/src/controllers/blog";

const db = prisma as any;
const blogId = "64b7f0f0f0f0f0f0f0f0f0f0";

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
  db.blog.update.mockResolvedValue({ id: blogId });
  db.blog.findMany.mockResolvedValue([]);
});

it("refuses to publish a post whose seller is deleted, and writes nothing", async () => {
  db.blog.findFirst.mockResolvedValue({ id: blogId, author: { isDeleted: true } });
  const res = makeRes();

  await publishBlog({ params: { blogId }, role: "admin", user: { id: "a1" } } as any, res, jest.fn());

  expect(res.status).toHaveBeenCalledWith(409);
  expect(res.json).toHaveBeenCalledWith(
    expect.objectContaining({ authorState: "deleted" }),
  );
  expect(db.blog.update).not.toHaveBeenCalled();
});

it("still publishes when the seller is live", async () => {
  db.blog.findFirst.mockResolvedValue({ id: blogId, author: { isDeleted: false } });
  const res = makeRes();

  await publishBlog({ params: { blogId }, role: "admin", user: { id: "a1" } } as any, res, jest.fn());

  expect(db.blog.update).toHaveBeenCalledWith(
    expect.objectContaining({ data: expect.objectContaining({ status: "Accepted" }) }),
  );
  expect(res.json).toHaveBeenCalledWith(
    expect.objectContaining({ message: "Blog published successfully." }),
  );
});

it("reads the author's state to decide, rather than assuming it", async () => {
  db.blog.findFirst.mockResolvedValue({ id: blogId, author: { isDeleted: false } });
  const res = makeRes();

  await publishBlog({ params: { blogId }, role: "admin", user: { id: "a1" } } as any, res, jest.fn());

  expect(db.blog.findFirst.mock.calls[0][0].select.author.select.isDeleted).toBe(true);
});

it("gives the admin list the author state it needs to flag a dead post", async () => {
  const res = makeRes();

  await getAllBlogsForAdmin({ role: "admin", query: {} } as any, res, jest.fn());

  const select = db.blog.findMany.mock.calls[0][0].include.author.select;
  expect(select.isDeleted).toBe(true);
  expect(select.isBlocked).toBe(true);
  expect(select).toEqual(blogAdminAuthorSelect());
});
