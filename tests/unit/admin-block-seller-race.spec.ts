// Row 360: blockSeller decides the new block flag and the verification pair from
// a row it read before the write. A verification review landing in that window
// used to be overwritten with the pair derived from the old row, which is how a
// seller ended up Approved with no verified badge. The write is now conditional
// on the two fields it derives from, and a miss is refused instead of written.

jest.mock("@packages/libs/imagekit", () => ({
  imagekit: { upload: jest.fn(), deleteFile: jest.fn(), url: jest.fn() },
}));

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    sellers: { findUnique: jest.fn(), update: jest.fn() },
  },
}));

jest.mock("../../apps/admin-service/src/utils/admin-audit", () => ({
  auditAdminAction: jest.fn(),
}));

jest.mock("@packages/mail", () => ({
  sendEmail: jest.fn().mockResolvedValue(true),
}));

import prisma from "@packages/libs/prisma";
import { auditAdminAction } from "../../apps/admin-service/src/utils/admin-audit";
import { blockSeller } from "../../apps/admin-service/src/controllers/admin/sellers";
import { reviewVerification } from "../../apps/admin-service/src/controllers/admin/verifications";

const db = prisma as any;
const SELLER_ID = "0123456789abcdef01234567";

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const call = async (seller: any) => {
  db.sellers.findUnique.mockResolvedValue(seller);
  const req: any = { params: { sellerId: SELLER_ID } };
  const res = makeRes();
  const next = jest.fn();
  await blockSeller(req, res, next);
  return { res, next };
};

const p2025 = () =>
  Object.assign(new Error("Record to update not found"), { code: "P2025" });

beforeEach(() => {
  jest.clearAllMocks();
});

describe("blockSeller", () => {
  it("writes only against the block flag and status it read", async () => {
    db.sellers.update.mockResolvedValue({
      id: SELLER_ID,
      isBlocked: true,
      email: "s@example.com",
    });

    await call({
      id: SELLER_ID,
      isBlocked: false,
      verificationStatus: "Approved",
      isVerified: true,
    });

    const arg = db.sellers.update.mock.calls[0][0];
    expect(arg.where).toEqual({
      id: SELLER_ID,
      isBlocked: false,
      verificationStatus: "Approved",
    });
  });

  it("refuses instead of writing when the seller changed between the read and the write", async () => {
    // The approve landed after findUnique and before update, so the conditional
    // write matches no row: the pair we would write is derived from a row that
    // no longer exists.
    db.sellers.update.mockRejectedValue(p2025());

    const { res, next } = await call({
      id: SELLER_ID,
      isBlocked: true,
      verificationStatus: "Approved",
      isVerified: true,
    });

    expect(db.sellers.update).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
    const error = next.mock.calls[0][0];
    expect(error.statusCode).toBe(409);
    expect(error.message).toMatch(/changed while the request was in flight/i);
    expect(auditAdminAction).not.toHaveBeenCalled();
  });

  it("still blocks an unchanged seller and audits it", async () => {
    db.sellers.update.mockResolvedValue({
      id: SELLER_ID,
      isBlocked: true,
      email: "s@example.com",
    });

    const { res, next } = await call({
      id: SELLER_ID,
      isBlocked: false,
      verificationStatus: "Approved",
      isVerified: true,
    });

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(auditAdminAction).toHaveBeenCalledWith(
      expect.anything(),
      "seller.block",
      expect.objectContaining({ id: SELLER_ID }),
    );
  });

  it("re-reads nothing and writes nothing for a missing seller", async () => {
    const { next } = await call(null);
    expect(db.sellers.update).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
  });
});

describe("reviewVerification", () => {
  const pendingSeller = {
    id: SELLER_ID,
    verificationStatus: "Pending",
    isBlocked: false,
    termsAccepted: true,
    name: "Seller",
    email: "s@example.com",
  };
  const req = () =>
    ({
      params: { sellerId: SELLER_ID },
      body: { action: "approve" },
      user: { id: "0123456789abcdef01234599" },
    }) as any;

  it("refuses an approval when the seller was blocked between the read and the write", async () => {
    // Admin B blocks the seller after A's read and before A's write. The guard
    // that refuses to approve a blocked seller only saw the row A read, so the
    // approval has to miss rather than put the badge back on a shut account.
    db.sellers.findUnique.mockResolvedValue(pendingSeller);
    db.sellers.update.mockRejectedValue(p2025());

    const res = makeRes();
    const next = jest.fn();
    await reviewVerification(req(), res, next);

    const arg = db.sellers.update.mock.calls[0][0];
    expect(arg.where).toEqual({
      id: SELLER_ID,
      isBlocked: false,
      verificationStatus: "Pending",
    });
    expect(next.mock.calls[0][0].statusCode).toBe(409);
    expect(auditAdminAction).not.toHaveBeenCalled();
  });

  it("approves against the row it read when nothing changed", async () => {
    db.sellers.findUnique.mockResolvedValue(pendingSeller);
    db.sellers.update.mockResolvedValue({ id: SELLER_ID });

    const res = makeRes();
    const next = jest.fn();
    await reviewVerification(req(), res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
  });
});
