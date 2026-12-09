// Row 439. The public blog reads served each commenter's account id beside their
// name, on routes anyone can call. A name is public by design and is not unique; an
// id is a join key, so the same commenter could be tied together across every post
// they comment on, and matched against any other surface that ships the same id.
//
// Row 376 fixed the identical defect for likers on these same two reads by removing
// the relation from the query and narrowing the row in the formatter. This is the
// comments sibling, so it is fixed the same way, in the same two places.
//
// What these cases prove, and why they fail for the right reason: the double below
// hands the handler a comment row that DOES carry the author's account id, exactly
// as the old select returned it. So the payload assertions cannot pass because the
// fixture was thin - the only thing that can strip the id is the handler's own
// narrowing, and removing it reds the payload cases. The query-argument assertions
// pin the other half: the select the handler sends asks for no `id`, so a real
// database has nothing to send. Removing the narrowing or restoring `id: true` in
// the select reds a different case each.
jest.mock("@packages/libs/imagekit", () => ({ imagekit: { upload: jest.fn() } }));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    blog: { findMany: jest.fn(), findFirst: jest.fn() },
    blogLike: { findUnique: jest.fn(), count: jest.fn() },
    blogComment: { findMany: jest.fn(), count: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import {
  getAllPublishedBlogs,
  getBlogById,
  getBlogComments,
  getMyCommentIds,
} from "../../apps/blog-service/src/controllers/blog";
import { ownsComment } from "../../apps/user-ui/src/utils/comment-controls";

const db = prisma as any;
const blogId = "64b7f0f0f0f0f0f0f0f0f0f0";
const commenterId = "64b7f0f0f0f0f0f0f0f0f00bb";
const commenterName = "Commenter McNameface";

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

// The row as the old select built it: the comment's own id (public, and what the
// page keys its list by), the author's name and mask flag, the avatar the two
// wider reads served, and the author's account id - the field this row removes.
const blogRow = (overrides: Record<string, unknown> = {}) => ({
  id: blogId,
  title: "A post",
  content: "<p>Body</p>",
  status: "Accepted",
  isDeleted: false,
  author: { id: "seller-1", name: "Shop", shop: { avatar: { url: "https://img/avatar.png" } } },
  likes: undefined,
  _count: { likes: 7, comments: 1 },
  comments: [
    {
      id: "comment-1",
      content: "Nice post",
      createdAt: new Date("2026-12-09T00:00:00Z"),
      user: {
        id: commenterId,
        name: commenterName,
        isDeleted: false,
        // The avatar row carries its own userId, and for a commenter that is the
        // same account id (images.userId, schema.prisma:10-24). A payload can
        // still leak it through user.avatar.userId after a patch that only
        // names user.id, so the fixture carries it and every payload assertion
        // below reads the whole serialised body rather than one key.
        avatar: { url: "https://img/commenter.png", userId: commenterId },
      },
    },
  ],
  ...overrides,
});

beforeEach(() => {
  jest.clearAllMocks();
  db.blog.findMany.mockResolvedValue([]);
  db.blog.findFirst.mockResolvedValue(null);
  db.blogLike.findUnique.mockResolvedValue(null);
  db.blogLike.count.mockResolvedValue(0);
  db.blogComment.findMany.mockResolvedValue([]);
  db.blogComment.count.mockResolvedValue(0);
});

describe("the public blog list", () => {
  it("asks for the comment's author name and mask flag, not the account id", async () => {
    db.blog.findMany.mockResolvedValue([blogRow()]);
    const res = makeRes();

    await getAllPublishedBlogs({ query: {} } as any, res, jest.fn());

    const author = db.blog.findMany.mock.calls[0][0].include.comments.select.user;
    expect(author.select).not.toHaveProperty("id");
    expect(author.select.name).toBe(true);
    expect(author.select.isDeleted).toBe(true);
  });

  it("answers with no commenter account id even when the row it was handed carries one", async () => {
    db.blog.findMany.mockResolvedValue([blogRow()]);
    const res = makeRes();

    await getAllPublishedBlogs({ query: {} } as any, res, jest.fn());

    const body = res.json.mock.calls[0][0];
    // The name still ships: it is the public attribution the card shows.
    expect(body.data[0].comments[0].user.name).toBe(commenterName);
    expect(body.data[0].comments[0].user).not.toHaveProperty("id");
    expect(JSON.stringify(body)).not.toContain(commenterId);
  });
});

describe("the public blog detail", () => {
  it("asks for the comment's author name and mask flag, not the account id", async () => {
    db.blog.findFirst.mockResolvedValue(blogRow());
    const res = makeRes();

    await getBlogById({ params: { blogId } } as any, res, jest.fn());

    const author = db.blog.findFirst.mock.calls[0][0].include.comments.select.user;
    expect(author.select).not.toHaveProperty("id");
    expect(author.select.name).toBe(true);
    expect(author.select.isDeleted).toBe(true);
    // The avatar stays: both wider reads served it and the page renders it.
    expect(author.select.avatar.select.url).toBe(true);
    // The avatar row carries its own userId, so asking for the whole row would
    // put the account id back under a different key.
    expect(author.select.avatar.select).not.toHaveProperty("userId");
    expect(author.select.avatar.select).not.toHaveProperty("id");
  });

  it("answers with no commenter account id even when the row it was handed carries one", async () => {
    db.blog.findFirst.mockResolvedValue(blogRow());
    const res = makeRes();

    await getBlogById({ params: { blogId } } as any, res, jest.fn());

    const body = res.json.mock.calls[0][0];
    expect(body.data.comments[0].user.name).toBe(commenterName);
    expect(body.data.comments[0].user).not.toHaveProperty("id");
    expect(JSON.stringify(body)).not.toContain(commenterId);
  });
});

describe("the paginated comments read", () => {
  it("asks for the author name and mask flag, not the account id", async () => {
    db.blog.findFirst.mockResolvedValue({ id: blogId });
    db.blogComment.findMany.mockResolvedValue([
      {
        id: "comment-1",
        content: "Nice post",
        createdAt: new Date("2026-12-09T00:00:00Z"),
        user: {
          id: commenterId,
          name: commenterName,
          isDeleted: false,
          // The avatar row carries its own userId, and for a commenter that is the
        // same account id (images.userId, schema.prisma:10-24). A payload can
        // still leak it through user.avatar.userId after a patch that only
        // names user.id, so the fixture carries it and every payload assertion
        // below reads the whole serialised body rather than one key.
        avatar: { url: "https://img/commenter.png", userId: commenterId },
        },
      },
    ]);
    db.blogComment.count.mockResolvedValue(1);
    const res = makeRes();

    await getBlogComments({ params: { blogId }, query: {} } as any, res, jest.fn());

    const author = db.blogComment.findMany.mock.calls[0][0].select.user;
    expect(author.select).not.toHaveProperty("id");
    expect(author.select.name).toBe(true);
    expect(author.select.isDeleted).toBe(true);

    const body = res.json.mock.calls[0][0];
    expect(body.data[0].user.name).toBe(commenterName);
    expect(body.data[0].user).not.toHaveProperty("id");
    expect(JSON.stringify(body)).not.toContain(commenterId);
  });

  it("still masks a deleted author's name", async () => {
    db.blog.findFirst.mockResolvedValue({ id: blogId });
    db.blogComment.findMany.mockResolvedValue([
      {
        id: "comment-1",
        content: "Nice post",
        createdAt: new Date("2026-12-09T00:00:00Z"),
        user: { id: commenterId, name: commenterName, isDeleted: true },
      },
    ]);
    db.blogComment.count.mockResolvedValue(1);
    const res = makeRes();

    await getBlogComments({ params: { blogId }, query: {} } as any, res, jest.fn());

    const body = res.json.mock.calls[0][0];
    expect(body.data[0].user.name).toBe("Deleted user");
    expect(body.data[0].user).not.toHaveProperty("id");
    expect(JSON.stringify(body)).not.toContain(commenterId);
  });
});

describe("the caller's own comment ids", () => {
  it("answers the caller's ids on this post and nothing else", async () => {
    db.blogComment.findMany.mockResolvedValue([{ id: "comment-1" }, { id: "comment-2" }]);
    const res = makeRes();

    await getMyCommentIds(
      { params: { blogId }, user: { id: "user-1" } } as any,
      res,
      jest.fn()
    );

    const where = db.blogComment.findMany.mock.calls[0][0].where;
    expect(where).toEqual({ blogId, userId: "user-1", isDeleted: false });
    // Ids only: the response carries no body, no author, no count.
    expect(res.json).toHaveBeenCalledWith({ success: true, commentIds: ["comment-1", "comment-2"] });
    const body = res.json.mock.calls[0][0];
    expect(Object.keys(body).sort()).toEqual(["commentIds", "success"]);
  });

  it("answers an empty set for a caller with no comments here", async () => {
    db.blogComment.findMany.mockResolvedValue([]);
    const res = makeRes();

    await getMyCommentIds(
      { params: { blogId }, user: { id: "user-1" } } as any,
      res,
      jest.fn()
    );

    expect(res.json).toHaveBeenCalledWith({ success: true, commentIds: [] });
  });
});

describe("ownsComment", () => {
  it("is true only for an id in the loaded set", () => {
    expect(ownsComment("comment-1", ["comment-1", "comment-2"])).toBe(true);
    expect(ownsComment("comment-3", ["comment-1"])).toBe(false);
  });

  it("is false while the set has not loaded or its request failed", () => {
    // The page then offers Report on every comment, which is the control that must
    // not disappear: a reader who cannot load their own ids can still report.
    expect(ownsComment("comment-1", undefined)).toBe(false);
    expect(ownsComment("comment-1", null)).toBe(false);
    expect(ownsComment("comment-1", [])).toBe(false);
  });
});
