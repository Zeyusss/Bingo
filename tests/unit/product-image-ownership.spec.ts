// Product images: every upload has an owner, and one shop's duplicate row for a
// file id is never permission to delete another shop's file.
jest.mock("@packages/libs/imagekit", () => ({
  imagekit: { upload: jest.fn(), deleteFile: jest.fn() },
}));

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    images: { findMany: jest.fn(), create: jest.fn(), deleteMany: jest.fn() },
  },
}));

jest.mock("@packages/libs/validation/validateImageBase64", () => ({
  isValidImageBase64: () => true,
}));

import { imagekit } from "@packages/libs/imagekit";
import prisma from "@packages/libs/prisma";
import {
  uploadProductImage,
  deleteProductImage,
} from "../../apps/product-service/src/controllers/product/images";

const cdn = imagekit as any;
const db = prisma as any;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const upload = async (seller: any) => {
  const res = makeRes();
  const next = jest.fn();
  await uploadProductImage(
    { body: { fileName: "data:image/png;base64,AAA" }, seller } as any,
    res,
    next,
  );
  return { res, next };
};

const remove = async (seller: any, fileId = "file-1") => {
  const res = makeRes();
  const next = jest.fn();
  await deleteProductImage({ body: { fileId }, seller } as any, res, next);
  return { res, next };
};

beforeEach(() => {
  jest.clearAllMocks();
  cdn.upload.mockResolvedValue({ fileId: "file-new", url: "https://ik.example/file-new" });
  cdn.deleteFile.mockResolvedValue({});
  db.images.create.mockResolvedValue({});
  db.images.deleteMany.mockResolvedValue({ count: 1 });
  db.images.findMany.mockResolvedValue([]);
});

describe("uploadProductImage", () => {
  it("records the uploading shop against the file", async () => {
    const { res } = await upload({ shop: { id: "shop-1" } });

    expect(db.images.create).toHaveBeenCalledWith({
      data: { file_id: "file-new", url: "https://ik.example/file-new", shopId: "shop-1" },
    });
    expect(res.status).toHaveBeenCalledWith(201);
  });

  it("refuses an upload with no shop, which would leave the file unowned", async () => {
    const { res } = await upload({});

    expect(res.status).toHaveBeenCalledWith(403);
    expect(cdn.upload).not.toHaveBeenCalled();
  });
});

describe("deleteProductImage", () => {
  it("deletes the file and only this shop's rows", async () => {
    db.images.findMany.mockResolvedValue([
      { shopId: "shop-1", products: null },
    ]);

    const { res } = await remove({ shop: { id: "shop-1" } });

    expect(cdn.deleteFile).toHaveBeenCalledWith("file-1");
    expect(db.images.deleteMany).toHaveBeenCalledWith({
      where: { file_id: "file-1", OR: [{ shopId: "shop-1" }, { products: { shopId: "shop-1" } }] },
    });
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it("refuses when another shop also holds a row for the same file", async () => {
    // This is the cross-seller delete: the first row is mine, the second is
    // another shop's product still showing the file.
    db.images.findMany.mockResolvedValue([
      { shopId: "shop-1", products: null },
      { shopId: null, products: { shopId: "shop-2" } },
    ]);

    const { res } = await remove({ shop: { id: "shop-1" } });

    expect(res.status).toHaveBeenCalledWith(403);
    expect(cdn.deleteFile).not.toHaveBeenCalled();
    expect(db.images.deleteMany).not.toHaveBeenCalled();
  });

  it("refuses to delete an image a live product still shows", async () => {
    db.images.findMany.mockResolvedValue([
      { shopId: "shop-1", products: { shopId: "shop-1", isDeleted: false } },
    ]);

    const { res } = await remove({ shop: { id: "shop-1" } });

    expect(res.status).toHaveBeenCalledWith(409);
    expect(cdn.deleteFile).not.toHaveBeenCalled();
  });

  it("deletes an image only a deleted product still points at", async () => {
    db.images.findMany.mockResolvedValue([
      { shopId: "shop-1", products: { shopId: "shop-1", isDeleted: true } },
    ]);

    const { res } = await remove({ shop: { id: "shop-1" } });

    expect(cdn.deleteFile).toHaveBeenCalledWith("file-1");
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it("refuses a file id nobody recorded", async () => {
    const { res } = await remove({ shop: { id: "shop-1" } });

    expect(res.status).toHaveBeenCalledWith(404);
    expect(cdn.deleteFile).not.toHaveBeenCalled();
  });
});
