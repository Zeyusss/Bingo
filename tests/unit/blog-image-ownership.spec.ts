// Row 380. A blog image upload used to write no row, take its folder from the
// request body, and leave no way to delete the file. That is a bill nobody can
// clean up: at 5MB an upload and 240 a minute one seller can push about 1.2GB a
// minute onto ImageKit and none of it is attributable or removable.
//
// What this proves: the upload writes a row carrying the seller's shop, the
// folder is the service's rather than the body's, a file is not left on the CDN
// when its row cannot be written, and the delete path decides ownership from the
// rows themselves (another shop's file is refused, an unrecorded file is not
// claimable). What it does not prove: that ImageKit accepts or refuses anything -
// the SDK is the double here - nor that a real database enforces the same rows.
jest.mock("@packages/libs/imagekit", () => ({
  imagekit: { upload: jest.fn(), deleteFile: jest.fn() },
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    images: { create: jest.fn(), findMany: jest.fn(), deleteMany: jest.fn() },
    blog: { findFirst: jest.fn() },
  },
}));

import { imagekit } from "@packages/libs/imagekit";
import prisma from "@packages/libs/prisma";
import {
  uploadBlogImage,
  deleteBlogImage,
} from "../../apps/blog-service/src/controllers/blog";

const db = prisma as any;
const ik = imagekit as any;

// A base64 body that passes the magic-byte check: the PNG signature, padded.
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString("base64");
const shopId = "64b7f0f0f0f0f0f0f0f0f0f01";

const seller = (shop: string | null = shopId) => ({
  id: "64b7f0f0f0f0f0f0f0f0f0f02",
  shop: shop ? { id: shop } : null,
});

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
  ik.upload.mockResolvedValue({ fileId: "file-1", url: "https://img/file-1.webp" });
  ik.deleteFile.mockResolvedValue({});
  db.images.create.mockResolvedValue({ id: "row-1" });
  db.images.findMany.mockResolvedValue([]);
  db.images.deleteMany.mockResolvedValue({ count: 1 });
  db.blog.findFirst.mockResolvedValue(null);
});

it("records the upload against the seller's shop", async () => {
  const res = makeRes();

  await uploadBlogImage(
    { body: { file: png, fileName: "cover.png" }, seller: seller() } as any,
    res,
    jest.fn(),
  );

  expect(db.images.create).toHaveBeenCalledWith({
    data: { file_id: "file-1", url: "https://img/file-1.webp", shopId },
  });
  expect(res.status).toHaveBeenCalledWith(201);
});

it("puts the file in the service's folder, not the one the caller asked for", async () => {
  const res = makeRes();

  await uploadBlogImage(
    {
      body: { file: png, fileName: "cover.png", folder: "/blogs/somebody-else" },
      seller: seller(),
    } as any,
    res,
    jest.fn(),
  );

  expect(ik.upload).toHaveBeenCalledWith(
    expect.objectContaining({ folder: `/blogs/${shopId}` }),
  );
});

it("refuses an upload from a seller with no shop, before it reaches ImageKit", async () => {
  const res = makeRes();

  await uploadBlogImage(
    { body: { file: png, fileName: "cover.png" }, seller: seller(null) } as any,
    res,
    jest.fn(),
  );

  expect(res.status).toHaveBeenCalledWith(403);
  expect(ik.upload).not.toHaveBeenCalled();
  expect(db.images.create).not.toHaveBeenCalled();
});

it("removes the file when its row cannot be written, so nothing is left unowned", async () => {
  db.images.create.mockRejectedValue(new Error("db down"));
  const next = jest.fn();
  const res = makeRes();

  await uploadBlogImage(
    { body: { file: png, fileName: "cover.png" }, seller: seller() } as any,
    res,
    next,
  );

  expect(ik.deleteFile).toHaveBeenCalledWith("file-1");
  expect(next).toHaveBeenCalled();
  expect(res.status).not.toHaveBeenCalledWith(201);
});

it("refuses to delete a file another shop recorded", async () => {
  db.images.findMany.mockResolvedValue([{ file_id: "file-1", url: "https://img/file-1.webp", shopId: "other-shop" }]);
  const res = makeRes();

  await deleteBlogImage(
    { params: { fileId: "file-1" }, seller: seller() } as any,
    res,
    jest.fn(),
  );

  expect(res.status).toHaveBeenCalledWith(403);
  expect(ik.deleteFile).not.toHaveBeenCalled();
  expect(db.images.deleteMany).not.toHaveBeenCalled();
});

// The one-row case above cannot tell `every` from `some`: with a single row the
// two operators agree. Two legacy rows for one file_id can, and the dedupe
// script exists because two rows for one file really did happen. The seller's
// row is listed first on purpose, so `some` would find it and allow the delete.
it("refuses a file when any one of its rows belongs to another shop", async () => {
  db.images.findMany.mockResolvedValue([
    { file_id: "file-1", url: "https://img/file-1.webp", shopId },
    { file_id: "file-1", url: "https://img/file-1.webp", shopId: "other-shop" },
  ]);
  const res = makeRes();

  await deleteBlogImage(
    { params: { fileId: "file-1" }, seller: seller() } as any,
    res,
    jest.fn(),
  );

  expect(res.status).toHaveBeenCalledWith(403);
  expect(ik.deleteFile).not.toHaveBeenCalled();
  expect(db.images.deleteMany).not.toHaveBeenCalled();
});

it("refuses a file nobody recorded", async () => {
  db.images.findMany.mockResolvedValue([]);
  const res = makeRes();

  await deleteBlogImage(
    { params: { fileId: "file-1" }, seller: seller() } as any,
    res,
    jest.fn(),
  );

  expect(res.status).toHaveBeenCalledWith(404);
  expect(ik.deleteFile).not.toHaveBeenCalled();
});

it("deletes the shop's own file and only the shop's rows", async () => {
  db.images.findMany.mockResolvedValue([{ file_id: "file-1", url: "https://img/file-1.webp", shopId }]);
  const res = makeRes();

  await deleteBlogImage(
    { params: { fileId: "file-1" }, seller: seller() } as any,
    res,
    jest.fn(),
  );

  expect(ik.deleteFile).toHaveBeenCalledWith("file-1");
  expect(db.images.deleteMany).toHaveBeenCalledWith({
    where: { file_id: "file-1", OR: [{ shopId }, { products: { shopId } }] },
  });
  expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
});

it("refuses a file a live product still shows", async () => {
  db.images.findMany.mockResolvedValue([
    { file_id: "file-1", url: "https://img/file-1.webp", shopId, products: { shopId, isDeleted: false } },
  ]);
  const res = makeRes();

  await deleteBlogImage(
    { params: { fileId: "file-1" }, seller: seller() } as any,
    res,
    jest.fn(),
  );

  expect(res.status).toHaveBeenCalledWith(409);
  expect(ik.deleteFile).not.toHaveBeenCalled();
});

it("refuses a file a live post wears as its cover", async () => {
  db.images.findMany.mockResolvedValue([{ file_id: "file-1", url: "https://img/file-1.webp", shopId }]);
  db.blog.findFirst.mockResolvedValue({ id: "blog-1" });
  const res = makeRes();

  await deleteBlogImage(
    { params: { fileId: "file-1" }, seller: seller() } as any,
    res,
    jest.fn(),
  );

  expect(res.status).toHaveBeenCalledWith(409);
  expect(ik.deleteFile).not.toHaveBeenCalled();
});
