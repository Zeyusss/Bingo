// Row 381. `reviewCommentReport` never read the report's status, so a report an
// admin had already dismissed could be flipped to REVIEWED with `deleteComment`
// and the comment the first pass cleared was deleted, with the response saying it
// worked. `deleteCommentByAdmin` settles a comment's open reports as REVIEWED, so
// the queue reaches this in either order.
//
// The double below is a one-row store that applies the `where` it is given, rather
// than a mock that returns whatever the test needs. That matters here: the
// guarantee is that the write only lands while the report is still pending, and a
// mock returning `count: 0` on demand would pass whether or not the handler asked
// for PENDING. Against a store that honours the filter, removing the filter makes
// the refusal tests fail, which is the point.
//
// What it does not prove: that MongoDB applies the filter atomically. The
// concurrency argument rests on the shape of the update (one conditional write,
// its count deciding), not on a race this test runs.
jest.mock("@packages/libs/imagekit", () => ({ imagekit: { upload: jest.fn() } }));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    blogCommentReport: { findUnique: jest.fn(), updateMany: jest.fn() },
    blogComment: { update: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import { reviewCommentReport } from "../../apps/blog-service/src/controllers/blog";

const db = prisma as any;
const reportId = "64b7f0f0f0f0f0f0f0f0f0f0";

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const req = (body: Record<string, unknown> = {}) => ({
  params: { reportId },
  body,
  role: "admin",
  user: { id: "admin-1" },
});

let report: { id: string; status: string; commentId: string };

beforeEach(() => {
  jest.clearAllMocks();
  report = { id: reportId, status: "PENDING", commentId: "c1" };

  db.blogCommentReport.findUnique.mockImplementation(async ({ where }: any) =>
    where.id === report.id ? { ...report } : null,
  );

  // A write that only lands when the row matches the `where` it was given.
  db.blogCommentReport.updateMany.mockImplementation(async ({ where, data }: any) => {
    if (where.id !== report.id) return { count: 0 };
    if (where.status !== undefined && report.status !== where.status) return { count: 0 };
    report = { ...report, ...data };
    return { count: 1 };
  });

  db.blogComment.update.mockResolvedValue({ id: "c1" });
});

it("claims the report with a write that only applies while it is pending", async () => {
  const res = makeRes();

  await reviewCommentReport(req({ action: "REVIEWED", deleteComment: true }) as any, res, jest.fn());

  expect(db.blogCommentReport.updateMany).toHaveBeenCalledWith({
    where: { id: reportId, status: "PENDING" },
    data: expect.objectContaining({ status: "REVIEWED" }),
  });
  expect(report.status).toBe("REVIEWED");
  expect(db.blogComment.update).toHaveBeenCalledWith(
    expect.objectContaining({ data: expect.objectContaining({ isDeleted: true }) }),
  );
  expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
});

it("refuses to flip a dismissed report, and says what state it is in", async () => {
  report.status = "DISMISSED";
  const res = makeRes();

  await reviewCommentReport(req({ action: "REVIEWED", deleteComment: true }) as any, res, jest.fn());

  expect(res.status).toHaveBeenCalledWith(409);
  expect(res.json).toHaveBeenCalledWith(
    expect.objectContaining({ success: false, status: "DISMISSED" }),
  );
  expect(report.status).toBe("DISMISSED");
  // The comment the first pass cleared is not deleted again.
  expect(db.blogComment.update).not.toHaveBeenCalled();
});

it("refuses the other direction too: a reviewed report is not re-dismissed", async () => {
  report.status = "REVIEWED";
  const res = makeRes();

  await reviewCommentReport(req({ action: "DISMISSED" }) as any, res, jest.fn());

  expect(res.status).toHaveBeenCalledWith(409);
  expect(res.json).toHaveBeenCalledWith(
    expect.objectContaining({ success: false, status: "REVIEWED" }),
  );
  expect(report.status).toBe("REVIEWED");
});

it("answers 404 when the report is gone rather than 409", async () => {
  db.blogCommentReport.findUnique.mockResolvedValue(null);
  const next = jest.fn();
  const res = makeRes();

  await reviewCommentReport(req({ action: "REVIEWED" }) as any, res, next);

  expect(next).toHaveBeenCalled();
  expect(db.blogCommentReport.updateMany).not.toHaveBeenCalled();
});
