jest.mock("@packages/libs/imagekit", () => ({
  imagekit: { upload: jest.fn(), deleteFile: jest.fn(), url: jest.fn() },
}));

// Demoting a seller or promoting them to admin only marked the seller row
// deleted, leaving the shop listed and its products buyable with nobody able to
// sign in as the seller.
jest.mock("@packages/libs/prisma", () => {
  const client: any = {
    sellers: { findFirst: jest.fn(), findUnique: jest.fn(), update: jest.fn() },
    shops: { update: jest.fn() },
    products: { updateMany: jest.fn() },
    users: { findFirst: jest.fn(), findUnique: jest.fn(), findMany: jest.fn(), create: jest.fn() },
  };
  // Wired through the shared double: the callback is handed the double's tx client, so a
  // write the product code makes on the root client while that transaction is open is
  // recorded and refused instead of landing in the same fake and looking like a write
  // inside the transaction.
  const double = require("../helpers/transaction-double").transactionDouble(client, { mode: "record" });
  // Kept a jest mock: this file re-answers $transaction per case.
  client.$transaction = jest.fn(double.$transaction);
  (globalThis as any).__double = double;
  return { __esModule: true, default: double.root };
});

import prisma from "@packages/libs/prisma";
import { retireSeller } from "../../apps/admin-service/src/controllers/admin/seller-retirement";
import { demoteSellerToUser } from "../../apps/admin-service/src/controllers/admin/sellers";
import { promoteSellerToAdmin } from "../../apps/admin-service/src/controllers/admin/admins";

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
  // The double's own transaction, not `cb(db)`: re-answering it here would hand the callback
  // the raw client back and the escape check would be watching nothing.
  db.$transaction.mockImplementation((globalThis as any).__double.$transaction);
  db.sellers.update.mockResolvedValue({ id: sid });
  db.shops.update.mockResolvedValue({ id: "shop-1" });
  db.products.updateMany.mockResolvedValue({ count: 3 });
  db.users.findMany.mockResolvedValue([]);
  db.users.create.mockResolvedValue({ id: "u1" });
  db.sellers.findUnique.mockResolvedValue({
    id: sid,
    name: "S",
    email: "s@example.com",
    shop: { id: "shop-1" },
  });
});

it("takes the shop and its products down when a seller is demoted", async () => {
  const res = makeRes();
  await demoteSellerToUser({ params: { sellerId: sid } } as any, res, jest.fn());

  expect(db.sellers.update).toHaveBeenCalledWith(
    expect.objectContaining({ data: expect.objectContaining({ isDeleted: true }) }),
  );
  expect(db.shops.update).toHaveBeenCalledWith(
    expect.objectContaining({ data: expect.objectContaining({ isDeleted: true }) }),
  );
  expect(db.products.updateMany).toHaveBeenCalledWith(
    expect.objectContaining({ where: { shopId: "shop-1", AND: [{ OR: [{ isDeleted: { not: true } }, { isDeleted: { isSet: false } }] }] } }),
  );
});

it("takes the shop down when a seller is promoted to admin", async () => {
  const res = makeRes();
  await promoteSellerToAdmin({ params: { sellerId: sid } } as any, res, jest.fn());

  expect(db.shops.update).toHaveBeenCalled();
  expect(db.products.updateMany).toHaveBeenCalled();
});

it("hides listings without a purge date on a demotion", async () => {
  await retireSeller(sid, { purgeProducts: false });

  expect(db.products.updateMany).toHaveBeenCalledWith(
    expect.objectContaining({ data: expect.objectContaining({ isDeleted: true, deletedAt: null }) }),
  );
});

it("gives a deleted seller's products a purge date", async () => {
  await retireSeller(sid, { purgeProducts: true });

  const data = db.products.updateMany.mock.calls[0][0].data;
  expect(data.deletedAt).toBeInstanceOf(Date);
});

it("does nothing for a seller that does not exist", async () => {
  db.sellers.findUnique.mockResolvedValue(null);
  expect(await retireSeller(sid)).toBeNull();
  expect(db.$transaction).not.toHaveBeenCalled();
});

it("clears the identity documents on the row when a seller is retired", async () => {
  // The files are deleted from ImageKit, so a row that kept their paths and
  // fileIds would hand a restored seller a verified account full of signed
  // URLs to documents that no longer exist.
  db.sellers.findUnique.mockResolvedValue({
    id: sid,
    shop: { id: "shop-1" },
    idFrontImage: "/seller_verification/front",
    idFrontFileId: "file-front",
    idBackImage: "/seller_verification/back",
    idBackFileId: "file-back",
    personalImage: "/seller_verification/selfie",
    personalFileId: "file-selfie",
    contractSignedImage: "/seller_verification/contract",
    contractFileId: "file-contract",
    verificationStatus: "Verified",
    isVerified: true,
  });

  await retireSeller(sid, { purgeProducts: true });

  expect(db.sellers.update).toHaveBeenCalledWith({
    where: { id: sid },
    data: expect.objectContaining({
      isDeleted: true,
      idFrontImage: null,
      idFrontFileId: null,
      idBackImage: null,
      idBackFileId: null,
      personalImage: null,
      personalFileId: null,
      contractSignedImage: null,
      contractFileId: null,
      isVerified: false,
      verificationStatus: "None",
    }),
  });
});

// The class this file was migrated for, made self-detecting: a file whose transactions
// never reach the double, or whose writes escape it, fails here rather than passing on a
// callback that ran somewhere else. afterAll, not afterEach: a refusal case that answers
// before any transaction is opened is legitimate, a file where none of them reaches the
// double is not.
afterAll(() => {
  const double = (globalThis as any).__double;
  double.assertTransactionRan();
  double.assertNoEscapes();
});
