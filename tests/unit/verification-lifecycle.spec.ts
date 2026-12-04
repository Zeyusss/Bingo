jest.mock("@packages/libs/imagekit", () => ({
  imagekit: { upload: jest.fn(), deleteFile: jest.fn(), url: jest.fn() },
}));

// A verification decision used to be terminal in both directions: a rejected
// seller could never resubmit, and an approved seller found to be fraudulent
// could never be revoked.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    sellers: { findUnique: jest.fn(), update: jest.fn() },
  },
}));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn().mockResolvedValue(true) }));
jest.mock("../../apps/admin-service/src/utils/name-email", () => ({ checkNameEmail: jest.fn() }));

import prisma from "@packages/libs/prisma";
import { reviewVerification } from "../../apps/admin-service/src/controllers/admin/verifications";
import { blockSeller } from "../../apps/admin-service/src/controllers/admin/sellers";

const db = prisma as any;
const sid = "64b7f0f0f0f0f0f0f0f0f0f0";

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
  db.sellers.update.mockResolvedValue({ id: sid, isBlocked: true, isVerified: false });
});

describe("reviewVerification", () => {
  it("lets an admin revoke an approved seller", async () => {
    db.sellers.findUnique.mockResolvedValue({
      id: sid,
      verificationStatus: "Approved",
      termsAccepted: true,
      name: "Shop",
      email: "s@example.com",
    });
    const res = makeRes();
    await reviewVerification(
      { params: { sellerId: sid }, body: { action: "reject", notes: "fraud" }, user: { id: "admin-1" } } as any,
      res,
      jest.fn(),
    );

    expect(db.sellers.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ verificationStatus: "Rejected", isVerified: false }),
      }),
    );
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it("refuses a seller who never submitted anything", async () => {
    db.sellers.findUnique.mockResolvedValue({
      id: sid,
      verificationStatus: "None",
      termsAccepted: true,
      name: "Shop",
      email: "s@example.com",
    });
    const next = jest.fn();
    await reviewVerification(
      { params: { sellerId: sid }, body: { action: "approve" }, user: { id: "admin-1" } } as any,
      makeRes(),
      next,
    );

    expect(next).toHaveBeenCalled();
    expect(db.sellers.update).not.toHaveBeenCalled();
  });
});

describe("blockSeller", () => {
  it("drops the verified badge when a seller is blocked", async () => {
    db.sellers.findUnique.mockResolvedValue({ id: sid, isBlocked: false });
    await blockSeller({ params: { sellerId: sid } } as any, makeRes(), jest.fn());

    expect(db.sellers.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ isBlocked: true, isVerified: false }) }),
    );
  });

  it("does not hand the badge back on unblock", async () => {
    db.sellers.findUnique.mockResolvedValue({ id: sid, isBlocked: true });
    await blockSeller({ params: { sellerId: sid } } as any, makeRes(), jest.fn());

    const data = db.sellers.update.mock.calls[0][0].data;
    expect(data.isBlocked).toBe(false);
    expect("isVerified" in data).toBe(false);
  });
});
