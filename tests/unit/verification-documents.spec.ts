// Seller verification documents: private files, signed links, and no copy left
// behind when one is replaced.
jest.mock("@packages/libs/imagekit", () => ({
  imagekit: {
    upload: jest.fn(),
    deleteFile: jest.fn(),
    url: jest.fn(),
  },
}));

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    sellers: { findUnique: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
  },
}));

jest.mock("@packages/error-handler", () => ({
  NotFoundError: class NotFoundError extends Error {},
  ValidationError: class ValidationError extends Error {},
}));

jest.mock("@packages/libs/validation/validateImageBase64", () => ({
  isValidImageBase64: () => true,
}));

import { imagekit } from "@packages/libs/imagekit";
import prisma from "@packages/libs/prisma";
import {
  signedVerificationUrl,
  VERIFICATION_URL_TTL_SECONDS,
} from "../../packages/libs/imagekit/verification";
import { uploadVerificationDocument } from "../../apps/seller-service/src/controllers/seller/verification";

const mockedImagekit = imagekit as any;
const db = prisma as any;

const call = async (documentType: string) => {
  const req: any = { body: { documentType, imageData: "data:image/png;base64,AAA" }, seller: { id: "seller-1" } };
  const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
  const next = jest.fn();
  await uploadVerificationDocument(req, res, next);
  return { res, next };
};

beforeEach(() => {
  jest.clearAllMocks();
  db.sellers.findUnique.mockResolvedValue({
    verificationStatus: "None",
    idFrontFileId: null,
    idBackFileId: null,
    personalFileId: null,
    contractFileId: null,
  });
  db.sellers.update.mockResolvedValue({});
  db.sellers.updateMany.mockResolvedValue({ count: 1 });
  mockedImagekit.upload.mockResolvedValue({
    isPrivateFile: true,
    fileId: "file-new",
    filePath: "/seller_verification/verification_idFront_seller-1_1",
    url: "https://ik.imagekit.io/x/seller_verification/verification_idFront_seller-1_1",
  });
  mockedImagekit.deleteFile.mockResolvedValue({});
  mockedImagekit.url.mockReturnValue("https://ik.imagekit.io/x/private?sig=1");
});

describe("uploadVerificationDocument", () => {
  it("uploads the document as a private file", async () => {
    await call("idFront");

    expect(mockedImagekit.upload).toHaveBeenCalledWith(
      expect.objectContaining({ isPrivateFile: true, folder: "/seller_verification" }),
    );
  });

  it("stores the path and the fileId, never the public URL", async () => {
    await call("idFront");

    // Null-or-absent, not just null: a row written before the fileId columns
    // existed has the field absent, and Prisma on Mongo does not match null
    // against an absent field.
    expect(db.sellers.updateMany).toHaveBeenCalledWith({
      where: {
        id: "seller-1",
        OR: [{ idFrontFileId: null }, { idFrontFileId: { isSet: false } }],
      },
      data: {
        idFrontImage: "/seller_verification/verification_idFront_seller-1_1",
        idFrontFileId: "file-new",
      },
    });
  });

  it("replaces a legacy document whose fileId field is absent", async () => {
    // Exactly the rows the purge script forces to re-upload: written before the
    // fileId columns existed, so the field is not there at all. The update used
    // to match nothing and every upload from such a seller was refused.
    db.sellers.findUnique.mockResolvedValue({
      verificationStatus: "None",
      idFrontImage: "/seller_verification/old",
    });

    await call("idFront");

    expect(db.sellers.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: "seller-1",
          OR: [{ idFrontFileId: null }, { idFrontFileId: { isSet: false } }],
        },
      }),
    );
    expect(db.sellers.updateMany.mock.results.length).toBe(1);
  });

  it("returns no URL at all", async () => {
    const { res } = await call("idFront");

    expect(res.json).toHaveBeenCalledWith({
      success: true,
      message: "Document uploaded successfully",
    });
    expect(JSON.stringify(res.json.mock.calls[0][0])).not.toContain("http");
  });

  it("deletes the document it replaces", async () => {
    db.sellers.findUnique.mockResolvedValue({
      verificationStatus: "Rejected",
      idFrontFileId: "file-old",
      idBackFileId: null,
      personalFileId: null,
      contractFileId: null,
    });

    await call("idFront");

    expect(mockedImagekit.deleteFile).toHaveBeenCalledWith("file-old");
  });

  it("keeps the new document when the old one cannot be deleted", async () => {
    db.sellers.findUnique.mockResolvedValue({
      verificationStatus: "Rejected",
      idFrontFileId: "file-old",
      idBackFileId: null,
      personalFileId: null,
      contractFileId: null,
    });
    mockedImagekit.deleteFile.mockRejectedValue(new Error("gone"));

    const { res, next } = await call("idFront");

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(db.sellers.updateMany).toHaveBeenCalled();
  });
});

describe("signedVerificationUrl", () => {
  it("signs a stored path and gives it a short life", () => {
    const url = signedVerificationUrl("/seller_verification/id-front");

    expect(mockedImagekit.url).toHaveBeenCalledWith({
      path: "/seller_verification/id-front",
      signed: true,
      expireSeconds: VERIFICATION_URL_TTL_SECONDS,
    });
    expect(url).toBe("https://ik.imagekit.io/x/private?sig=1");
  });

  it("refuses to hand back an old public URL", () => {
    // Rows written before the files went private hold a full URL. Signing it
    // is impossible, and returning it would be the leak this replaced.
    expect(
      signedVerificationUrl("https://ik.imagekit.io/x/seller_verification/old.jpg"),
    ).toBeUndefined();
  });

  it("returns nothing for an empty field", () => {
    expect(signedVerificationUrl(null)).toBeUndefined();
    expect(signedVerificationUrl(undefined)).toBeUndefined();
  });
  it("refuses to store a document that did not land private", async () => {
    // isPrivateFile is an ImageKit API parameter, not a typed SDK option: if it
    // is dropped, the file is public and the signed URL still works, so the
    // upload has to be checked rather than trusted.
    mockedImagekit.upload.mockResolvedValue({
      isPrivateFile: false,
      fileId: "file-public",
      filePath: "/seller_verification/x",
      url: "https://ik.imagekit.io/x/seller_verification/x",
    });

    const { next } = await call("idFront");

    expect(next).toHaveBeenCalled();
    expect(db.sellers.updateMany).not.toHaveBeenCalled();
    // The one branch where the file really is public: it must not be left on
    // the CDN just because the row refused to point at it.
    expect(mockedImagekit.deleteFile).toHaveBeenCalledWith("file-public");
  });

  it("takes its own file back out when it loses a race for the same document", async () => {
    db.sellers.updateMany.mockResolvedValue({ count: 0 });

    const { next } = await call("idFront");

    expect(next).toHaveBeenCalled();
    expect(mockedImagekit.deleteFile).toHaveBeenCalledWith("file-new");
  });
});
