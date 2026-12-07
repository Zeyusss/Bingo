// Row 604: deleting a comment settles the reports about it, and that write's
// count was never read. The failure it hid: the comment is already deleted, the
// reports write throws, the handler answers 500, and the admin's retry finds no
// comment (404) - so the reports stay PENDING for good and the queue keeps
// showing reports about a comment that no longer exists.
//
// The assertion that carries the behaviour is the response: a delete that
// happened is reported as one, and the reports that were not settled are said
// out loud instead of being turned into an error about the delete.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    blogComment: { findFirst: jest.fn(), update: jest.fn() },
    blogCommentReport: { updateMany: jest.fn() },
  },
}));
jest.mock("@packages/libs/imagekit", () => ({ imagekit: {} }));

import prisma from "@packages/libs/prisma";
import { deleteCommentByAdmin } from "../../apps/blog-service/src/controllers/blog";

const db = prisma as any;
const commentId = "64b7f0f0f0f0f0f0f0f0f0f0";

const run = async () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  const next = jest.fn();
  const logger = { logUserAction: jest.fn() };
  await deleteCommentByAdmin(
    {
      params: { commentId },
      user: { id: "admin-1" },
      role: "admin",
      logger,
    } as any,
    res,
    next,
  );
  return { res, next, logger };
};

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, "error").mockImplementation(() => {});
  db.blogComment.findFirst.mockResolvedValue({ id: commentId, blogId: "blog-1" });
  db.blogComment.update.mockResolvedValue({});
  db.blogCommentReport.updateMany.mockResolvedValue({ count: 1 });
});

afterEach(() => {
  (console.error as jest.Mock).mockRestore?.();
});

describe("row 604: deleteCommentByAdmin reads the count of the reports write", () => {
  it("reports the delete that happened when the reports could not be settled", async () => {
    db.blogCommentReport.updateMany.mockRejectedValue(new Error("write conflict"));

    const { res, next } = await run();

    expect(next).not.toHaveBeenCalled();
    expect(res.status).not.toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({ success: true, message: "Comment deleted." });
    expect(console.error).toHaveBeenCalledWith(
      expect.stringContaining("they stay PENDING in the moderation queue"),
    );
  });

  it("says nothing about reports when the comment had none open", async () => {
    db.blogCommentReport.updateMany.mockResolvedValue({ count: 0 });

    const { logger } = await run();

    expect(logger.logUserAction).toHaveBeenCalledTimes(1);
    expect(logger.logUserAction).toHaveBeenCalledWith(
      "Deleted comment (admin)",
      "admin-1",
      expect.objectContaining({ commentId }),
    );
  });

  it("records how many reports the removal decided", async () => {
    db.blogCommentReport.updateMany.mockResolvedValue({ count: 2 });

    const { logger } = await run();

    expect(logger.logUserAction).toHaveBeenCalledWith(
      "Settled comment reports by deletion",
      "admin-1",
      { commentId, reports: 2 },
    );
  });
});
