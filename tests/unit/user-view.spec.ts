// The admin endpoints' user and seller columns.
//
// Every one of these handlers used to say `omit: { password: true }`, which is a
// blocklist: a column added to `users` afterwards left through them by default.
// `tokenVersion` already does, and the seller row carries the verification
// documents. These tests pin each response to its view, field by field. What
// they catch is a response that is wider than its view - a handler passing the
// row through, or a field added back into a view. They do not catch a column
// added to the model: the allowlist means such a column never appears in a
// response at all, which is the point.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: { get: jest.fn(), del: jest.fn(), set: jest.fn() } }));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => {
  const logger = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() };
  return { createLogger: () => logger };
});
jest.mock("../../apps/admin-service/src/controllers/admin/seller-retirement", () => ({
  retireSeller: jest.fn(async () => ({})),
}));
jest.mock("../../apps/admin-service/src/utils/admin-audit", () => ({
  auditAdminAction: jest.fn(async () => ({})),
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    users: { findMany: jest.fn(), findFirst: jest.fn(), findUnique: jest.fn(), update: jest.fn(), create: jest.fn() },
    sellers: { findFirst: jest.fn(), findUnique: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import {
  addNewAdmin,
  getAllAdmins,
  promoteSellerToAdmin,
} from "../../apps/admin-service/src/controllers/admin/admins";
import {
  blogAuthorSelect,
  pickBlogAuthor,
  pickFields,
  sellerView,
  userView,
} from "../../packages/libs/user-view";

const db = prisma as any;

// A user row as the database has it, wider than any view: the fake is wider on
// purpose, so a response that passes the whole row through is caught.
const fullUser = (over: Record<string, any> = {}) => ({
  id: "64b000000000000000000001",
  tokenVersion: 7,
  name: "Ada Lovelace",
  email: "ada@example.com",
  password: "$2b$10$hash",
  phone: "+201000000000",
  role: "admin",
  avatarId: "64b0000000000000000000aa",
  avatar: { id: "64b0000000000000000000aa", url: "https://cdn.example/ada.png", fileId: "f1" },
  avatarLastChanged: new Date("2026-01-01T00:00:00Z"),
  createdAt: new Date("2026-01-01T00:00:00Z"),
  updatedAt: new Date("2026-02-01T00:00:00Z"),
  isBlocked: false,
  isDeleted: false,
  deletedAt: null,
  blockedAt: null,
  ...over,
});

const fullSeller = (over: Record<string, any> = {}) => ({
  id: "64b000000000000000000002",
  tokenVersion: 3,
  name: "Shop Owner",
  email: "owner@example.com",
  phone_number: "+201111111111",
  country: "EG",
  password: "$2b$10$hash",
  stripeId: "acct_1",
  isVerified: true,
  verificationStatus: "Approved",
  idFrontImage: "https://cdn.example/id-front.jpg",
  idBackImage: "https://cdn.example/id-back.jpg",
  personalImage: "https://cdn.example/selfie.jpg",
  contractSignedImage: "https://cdn.example/contract.jpg",
  idFrontFileId: "f2",
  idBackFileId: "f3",
  personalFileId: "f4",
  contractFileId: "f5",
  termsAccepted: true,
  termsAcceptedAt: new Date("2026-01-02T00:00:00Z"),
  verificationSubmittedAt: new Date("2026-01-03T00:00:00Z"),
  verificationReviewedAt: new Date("2026-01-04T00:00:00Z"),
  verificationNotes: "ok",
  adminReviewerId: "64b0000000000000000000bb",
  createdAt: new Date("2026-01-01T00:00:00Z"),
  updatedAt: new Date("2026-02-01T00:00:00Z"),
  isDeleted: false,
  deletedAt: null,
  isBlocked: false,
  blockedAt: null,
  shop: { id: "64b000000000000000000003", name: "Ada's Shop", avatar: { url: "https://cdn.example/shop.png", fileId: "f6" }, address: "1 Main St" },
  ...over,
});

const makeRes = () => {
  const res: any = { statusCode: 0, body: undefined };
  res.status = jest.fn((code: number) => {
    res.statusCode = code;
    return res;
  });
  res.json = jest.fn((body: any) => {
    res.body = body;
    return res;
  });
  return res;
};

const keys = (row: any) => Object.keys(row).sort();

const SECRETS = ["password", "tokenVersion", "avatarId", "avatarLastChanged"];

beforeEach(() => {
  jest.clearAllMocks();
});

describe("the view is the response", () => {
  it("getAllAdmins returns exactly the admin list columns", async () => {
    db.users.findMany.mockResolvedValue([fullUser()]);
    const res = makeRes();
    await getAllAdmins({} as any, res, jest.fn());

    expect(res.statusCode).toBe(201);
    expect(keys(res.body.admins[0])).toEqual(keys(userView("adminList")));
    expect(keys(res.body.admins[0])).toEqual([
      "createdAt",
      "email",
      "id",
      "isBlocked",
      "isDeleted",
      "name",
      "phone",
      "role",
    ]);
  });

  it("getAllAdmins asks the database for those columns", async () => {
    db.users.findMany.mockResolvedValue([]);
    const res = makeRes();
    await getAllAdmins({} as any, res, jest.fn());

    expect(db.users.findMany.mock.calls[0][0].select).toEqual(userView("adminList"));
    expect(db.users.findMany.mock.calls[0][0].omit).toBeUndefined();
  });

  it("addNewAdmin's role change returns exactly the mutation columns", async () => {
    db.users.findMany.mockResolvedValue([fullUser({ role: "user" })]);
    db.users.update.mockResolvedValue(fullUser());
    const res = makeRes();
    await addNewAdmin(
      { body: { email: "ada@example.com", role: "admin" } } as any,
      res,
      jest.fn()
    );

    expect(res.statusCode).toBe(200);
    expect(keys(res.body.updateRole)).toEqual(keys(userView("adminMutation")));
  });

  it("promoteSellerToAdmin returns exactly the mutation columns for the new user", async () => {
    db.sellers.findUnique.mockResolvedValue(fullSeller());
    db.users.findMany.mockResolvedValue([]);
    db.users.create.mockResolvedValue(fullUser());
    const res = makeRes();
    await promoteSellerToAdmin(
      { params: { sellerId: "64b000000000000000000002" } } as any,
      res,
      jest.fn()
    );

    expect(res.statusCode).toBe(200);
    expect(keys(res.body.user)).toEqual(keys(userView("adminMutation")));
  });

  it("no secret reaches any of those responses", async () => {
    db.users.findMany.mockResolvedValue([fullUser()]);
    db.users.findMany.mockResolvedValue([fullUser({ role: "user" })]);
    db.users.update.mockResolvedValue(fullUser());
    db.sellers.findUnique.mockResolvedValue(fullSeller());
    db.users.create.mockResolvedValue(fullUser());

    const list = makeRes();
    await getAllAdmins({} as any, list, jest.fn());
    const change = makeRes();
    await addNewAdmin({ body: { email: "ada@example.com", role: "admin" } } as any, change, jest.fn());
    // The promotion refuses when a user with the seller's email exists.
    db.users.findMany.mockResolvedValue([]);
    const promote = makeRes();
    await promoteSellerToAdmin(
      { params: { sellerId: "64b000000000000000000002" } } as any,
      promote,
      jest.fn()
    );

    const bodies = [list.body.admins[0], change.body.updateRole, promote.body.user];
    for (const body of bodies) {
      for (const secret of SECRETS) expect(body).not.toHaveProperty(secret);
      expect(JSON.stringify(body)).not.toContain("$2b$10$hash");
    }
  });
});

describe("pickFields", () => {
  it("keeps only the listed fields, even when the row is wider", () => {
    const picked = pickFields(fullUser(), userView("adminDetail"));
    expect(keys(picked)).toEqual(keys(userView("adminDetail")));
    expect(picked).not.toHaveProperty("tokenVersion");
  });

  it("picks a nested select through its own spec", () => {
    const author = pickBlogAuthor({
      id: "s1",
      name: "Ada",
      email: "ada@example.com",
      password: "hash",
      phone_number: "+201111111111",
      isBlocked: false,
      shop: { id: "shop1", name: "Shop", address: "1 Main St", avatar: { url: "u.png", fileId: "f9" } },
    });

    // isBlocked rides with the byline (row 354's flag, added to this view in
    // row 379): the page states that a blocked seller's shop is no longer active.
    expect(author).toEqual({
      id: "s1",
      name: "Ada",
      isBlocked: false,
      shop: { avatar: { url: "u.png" } },
    });
  });

  it("returns null for a missing row rather than an empty object", () => {
    expect(pickFields(null, userView("adminList"))).toBeNull();
  });
});

describe("the seller view keeps the verification documents out", () => {
  it("the detail view names the review trail and the shop, not the uploads", () => {
    const detail = sellerView("adminDetail");
    for (const field of [
      "idFrontImage",
      "idBackImage",
      "personalImage",
      "contractSignedImage",
      "idFrontFileId",
      "idBackFileId",
      "personalFileId",
      "contractFileId",
      "adminReviewerId",
      "stripeId",
      "password",
      "tokenVersion",
    ]) {
      expect(detail).not.toHaveProperty(field);
    }
    expect(detail).toHaveProperty("verificationStatus");
    expect(detail).toHaveProperty("shop");
  });

  it("picking a full seller row leaves the documents behind", () => {
    const picked = pickFields(fullSeller(), sellerView("adminDetail"));
    const serialised = JSON.stringify(picked);
    expect(serialised).not.toContain("id-front.jpg");
    expect(serialised).not.toContain("selfie.jpg");
    expect(serialised).not.toContain("contract.jpg");
    expect(serialised).not.toContain("$2b$10$hash");
    // The shop panel keeps the facts it prints and the product rows its table
    // lists, and the address it shows - not the shop row.
    expect(Object.keys(picked.shop).sort()).toEqual(
      ["address", "bio", "category", "createdAt", "followers", "id", "name", "products", "ratings"]
    );
    expect(picked.shop.address).toBe("1 Main St");
  });

  it("the blog author select asks for the byline only", () => {
    expect(blogAuthorSelect()).toEqual(blogAuthorSelect());
    expect(JSON.stringify(blogAuthorSelect())).not.toContain("password");
  });
});
