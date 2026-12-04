jest.mock("@packages/libs/imagekit", () => ({
  imagekit: { upload: jest.fn(), deleteFile: jest.fn(), url: jest.fn() },
}));

// Revoking an approved seller's verification must say why.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { sellers: { findUnique: jest.fn(), update: jest.fn() } },
}));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn().mockResolvedValue(true) }));
jest.mock("@packages/libs/logs/send-logs", () => ({ sendLog: jest.fn().mockResolvedValue(undefined) }));

import prisma from "@packages/libs/prisma";
import { reviewVerification } from "../../apps/admin-service/src/controllers/admin/verifications";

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
  db.sellers.update.mockResolvedValue({});
});

const seller = (status: string) => ({
  id: sid,
  verificationStatus: status,
  termsAccepted: true,
  name: "Shop",
  email: "s@example.com",
});

it("refuses to revoke an approved seller without a reason", async () => {
  db.sellers.findUnique.mockResolvedValue(seller("Approved"));
  const next = jest.fn();
  await reviewVerification(
    { params: { sellerId: sid }, body: { action: "reject" }, user: { id: "a1" } } as any,
    makeRes(),
    next,
  );

  expect(next.mock.calls[0][0].message).toMatch(/reason is required/i);
  expect(db.sellers.update).not.toHaveBeenCalled();
});

it("refuses a blank reason too", async () => {
  db.sellers.findUnique.mockResolvedValue(seller("Approved"));
  const next = jest.fn();
  await reviewVerification(
    { params: { sellerId: sid }, body: { action: "require_resubmission", notes: "   " }, user: { id: "a1" } } as any,
    makeRes(),
    next,
  );

  expect(next).toHaveBeenCalled();
  expect(db.sellers.update).not.toHaveBeenCalled();
});

it("revokes an approved seller once a reason is given", async () => {
  db.sellers.findUnique.mockResolvedValue(seller("Approved"));
  const res = makeRes();
  await reviewVerification(
    { params: { sellerId: sid }, body: { action: "reject", notes: "ID does not match the shop owner" }, user: { id: "a1" } } as any,
    res,
    jest.fn(),
  );

  expect(db.sellers.update).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({
        verificationStatus: "Rejected",
        verificationNotes: "ID does not match the shop owner",
      }),
    }),
  );
  expect(res.status).toHaveBeenCalledWith(200);
});

it("still lets an admin reject a pending seller without notes", async () => {
  db.sellers.findUnique.mockResolvedValue(seller("Pending"));
  const res = makeRes();
  await reviewVerification(
    { params: { sellerId: sid }, body: { action: "reject" }, user: { id: "a1" } } as any,
    res,
    jest.fn(),
  );

  expect(res.status).toHaveBeenCalledWith(200);
});
