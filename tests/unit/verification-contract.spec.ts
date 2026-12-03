// Verification submission requires the signed contract, and both the seller
// status endpoint and the admin review expose it.
jest.mock("@packages/libs/imagekit", () => ({
  imagekit: { upload: jest.fn() },
}));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { sellers: { findUnique: jest.fn(), update: jest.fn() } },
}));

import prisma from "@packages/libs/prisma";
import {
  getVerificationStatus,
  submitVerification,
} from "../../apps/seller-service/src/controllers/seller/verification";
import { getVerificationDetails } from "../../apps/admin-service/src/controllers/admin/verifications";

const db = prisma as any;
const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};
const next = jest.fn();

const complete = {
  idFrontImage: "https://img/f.jpg",
  idBackImage: "https://img/b.jpg",
  personalImage: "https://img/p.jpg",
  contractSignedImage: "https://img/c.jpg",
  termsAccepted: true,
  verificationStatus: "None",
};

beforeEach(() => {
  jest.clearAllMocks();
  db.sellers.update.mockResolvedValue({});
});

it("submitVerification rejects a missing signed contract", async () => {
  db.sellers.findUnique.mockResolvedValue({
    ...complete,
    contractSignedImage: null,
  });
  await submitVerification({ seller: { id: "s1" } } as any, makeRes(), next);
  expect(db.sellers.update.mock.calls.length).toBe(0);
  expect(next.mock.calls[0][0].message).toMatch(/signed contract/);
});

it("submitVerification accepts a complete document set", async () => {
  db.sellers.findUnique.mockResolvedValue(complete);
  const res = makeRes();
  await submitVerification({ seller: { id: "s1" } } as any, res, next);
  expect(db.sellers.update.mock.calls[0][0].data.verificationStatus).toBe(
    "Pending",
  );
  expect(res.status).toHaveBeenCalledWith(200);
});

it("seller status and admin review both return the contract image", async () => {
  db.sellers.findUnique.mockResolvedValue({});
  await getVerificationStatus({ seller: { id: "s1" } } as any, makeRes(), next);
  expect(
    db.sellers.findUnique.mock.calls[0][0].select.contractSignedImage,
  ).toBe(true);

  db.sellers.findUnique.mockClear();
  db.sellers.findUnique.mockResolvedValue({});
  await getVerificationDetails(
    { params: { sellerId: "64b7f0f0f0f0f0f0f0f0f0f0" } } as any,
    makeRes(),
    next,
  );
  expect(
    db.sellers.findUnique.mock.calls[0][0].select.contractSignedImage,
  ).toBe(true);
});
