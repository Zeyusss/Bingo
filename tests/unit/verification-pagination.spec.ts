jest.mock("@packages/libs/imagekit", () => ({
  imagekit: { upload: jest.fn(), deleteFile: jest.fn(), url: jest.fn() },
}));

// Admin verification lists clamp page/limit so a huge or garbage query
// cannot force an unbounded database read.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { sellers: { findMany: jest.fn(), count: jest.fn() } },
}));

import prisma from "@packages/libs/prisma";
import {
  getPendingVerifications,
  getVerificationHistory,
} from "../../apps/admin-service/src/controllers/admin/verifications";

const db = prisma as any;
const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};
const next = jest.fn();

beforeEach(() => {
  jest.clearAllMocks();
  db.sellers.findMany.mockResolvedValue([]);
  db.sellers.count.mockResolvedValue(0);
});

describe("verification list pagination clamps", () => {
  it("caps an oversized limit at 100 on pending verifications", async () => {
    const req: any = { query: { limit: "1000000", page: "1" } };
    const res = makeRes();
    await getPendingVerifications(req, res as any, next);
    expect(db.sellers.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: 100, skip: 0 }),
    );
  });

  it("falls back to defaults on garbage input", async () => {
    const req: any = { query: { limit: "abc", page: "-3" } };
    const res = makeRes();
    await getPendingVerifications(req, res as any, next);
    expect(db.sellers.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: 10, skip: 0 }),
    );
    const body = res.json.mock.calls[0][0];
    expect(body.pagination.currentPage).toBe(1);
  });

  it("caps the limit on verification history too", async () => {
    const req: any = { query: { limit: "99999", page: "2" } };
    const res = makeRes();
    await getVerificationHistory(req, res as any, next);
    expect(db.sellers.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: 100, skip: 100 }),
    );
  });
});
