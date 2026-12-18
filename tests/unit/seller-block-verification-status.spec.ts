// "Verified" had two definitions. Blocking a seller cleared isVerified (the
// badge) and left verificationStatus at "Approved", so the verification stats
// and the status filter counted a seller who cannot sell, and the seller's own
// page returned Approved and not-verified together after an unblock. Blocking
// now moves both. And approving a blocked seller used to set isVerified true on
// a shut account; that is refused.
import { transactionView } from "../helpers/interactive-transaction-fixture";

jest.mock("@packages/libs/imagekit", () => ({
  imagekit: { upload: jest.fn(), deleteFile: jest.fn(), url: jest.fn() },
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    sellers: { findUnique: jest.fn(), update: jest.fn() },
    $transaction: jest.fn(),
  },
}));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn().mockResolvedValue(true) }));
jest.mock("@packages/libs/logs/send-logs", () => ({ sendLog: jest.fn().mockResolvedValue(undefined) }));

import prisma from "@packages/libs/prisma";
import { blockSeller } from "../../apps/admin-service/src/controllers/admin/sellers";
import { reviewVerification } from "../../apps/admin-service/src/controllers/admin/verifications";

const db = prisma as any;
const sid = "64b7f0f0f0f0f0f0f0f0f0f0";
const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

// A seller store that applies the update it is given, so the assertions read
// the state a later query would see, not the arguments of one call.
const store: any = {};
beforeEach(() => {
  jest.clearAllMocks();
  db.$transaction.mockImplementation((cb: any) => cb(transactionView(db)));
  db.sellers.findUnique.mockImplementation(async () => ({ ...store }));
  db.sellers.update.mockImplementation(async ({ data }: any) => {
    Object.assign(store, data);
    return { ...store, id: sid, email: "s@example.com" };
  });
});
const seed = (row: any) => {
  for (const key of Object.keys(store)) delete store[key];
  Object.assign(store, { id: sid, email: "s@example.com", name: "Shop", termsAccepted: true }, row);
};

const block = () => blockSeller({ params: { sellerId: sid }, user: { id: "a1" } } as any, makeRes(), jest.fn());
const review = (action: string, notes?: string) => {
  const next = jest.fn();
  return reviewVerification(
    { params: { sellerId: sid }, body: { action, notes }, user: { id: "a1" } } as any,
    makeRes(),
    next,
  ).then(() => next);
};

it("blocking an Approved seller moves both fields: not verified, back to Pending", async () => {
  seed({ isBlocked: false, isVerified: true, verificationStatus: "Approved" });
  await block();
  expect(store.isBlocked).toBe(true);
  expect(store.isVerified).toBe(false);
  expect(store.verificationStatus).toBe("Pending");
});

it("blocking a seller who was never approved leaves the status alone", async () => {
  for (const status of ["Rejected", "Pending", "RequiresResubmission", "None"]) {
    seed({ isBlocked: false, isVerified: false, verificationStatus: status });
    await block();
    expect(store.verificationStatus).toBe(status);
  }
});

it("unblocking does not hand the badge back", async () => {
  seed({ isBlocked: true, isVerified: false, verificationStatus: "Pending" });
  await block();
  expect(store.isBlocked).toBe(false);
  expect(store.isVerified).toBe(false);
  expect(store.verificationStatus).toBe("Pending");
});

it("refuses to approve a blocked seller", async () => {
  seed({ isBlocked: true, isVerified: false, verificationStatus: "Pending" });
  const next = await review("approve");
  expect(next.mock.calls[0][0].message).toMatch(/blocked/i);
  expect(db.sellers.update).not.toHaveBeenCalled();
});

it("still approves an unblocked seller", async () => {
  seed({ isBlocked: false, isVerified: false, verificationStatus: "Pending" });
  const next = await review("approve");
  expect(next).not.toHaveBeenCalled();
  expect(store.isVerified).toBe(true);
  expect(store.verificationStatus).toBe("Approved");
});
