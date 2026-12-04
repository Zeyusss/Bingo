// Verification documents can only change while a verification is editable.
jest.mock("@packages/libs/imagekit", () => ({
  imagekit: { upload: jest.fn() },
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { sellers: { findUnique: jest.fn(), update: jest.fn() } },
}));

import prisma from "@packages/libs/prisma";
import { imagekit } from "@packages/libs/imagekit";
import { uploadVerificationDocument } from "../../apps/seller-service/src/controllers/seller/verification";

const db = prisma as any;
const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};
const next = jest.fn();
// minimal JPEG header so the base64 check passes
const jpeg = "/9j/4AAQSkZJRg==";
const run = (status: string | null) => {
  db.sellers.findUnique.mockResolvedValue(
    status === null ? null : { verificationStatus: status },
  );
  (imagekit.upload as jest.Mock).mockResolvedValue({ url: "https://img/x.jpg" });
  db.sellers.update.mockResolvedValue({});
  return uploadVerificationDocument(
    {
      seller: { id: "s1" },
      body: { documentType: "idFront", imageData: jpeg },
    } as any,
    makeRes(),
    next,
  );
};

beforeEach(() => jest.clearAllMocks());

it("allows uploads while the verification is being put together", async () => {
  await run("None");
  await run("RequiresResubmission");
  expect((imagekit.upload as jest.Mock).mock.calls.length).toBe(2);
});

// A rejection has to be answerable. Blocking it left a rejected seller with no
// way back except a new account.
it("allows uploads again after a rejection", async () => {
  await run("Rejected");
  expect((imagekit.upload as jest.Mock).mock.calls.length).toBe(1);
});

it("blocks uploads once submitted or approved", async () => {
  await run("Pending");
  await run("Approved");
  expect((imagekit.upload as jest.Mock).mock.calls.length).toBe(0);
  expect(next).toHaveBeenCalledTimes(2);
  expect(next.mock.calls[0][0].message).toMatch(/Documents can only be changed/);
});

it("returns not found for a missing seller", async () => {
  await run(null);
  expect(next.mock.calls[0][0].message).toMatch(/Seller not found/);
});
