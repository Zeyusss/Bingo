// Every surface that used to answer with a user or seller row minus its
// password, checked at the response boundary.
//
// The fake rows below are wider than any view on purpose: they carry the
// password hash, the token version, the avatar bookkeeping and the seller's
// verification documents. A handler that passes the row through fails here, and
// so does a field added back into a view, because each response's keys must be
// a subset of its view's keys. A column added to either model is a different
// case: the allowlist means it never reaches a response, so nothing here has to
// fail for it to stay out.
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
jest.mock("@packages/libs/imagekit", () => ({
  __esModule: true,
  imagekit: { url: jest.fn(() => "https://signed.example/doc"), upload: jest.fn(), deleteFile: jest.fn() },
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    users: { findMany: jest.fn(), findUnique: jest.fn(), update: jest.fn(), create: jest.fn(), count: jest.fn() },
    sellers: {
      findMany: jest.fn(),
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      update: jest.fn(),
      create: jest.fn(),
      count: jest.fn(),
    },
    shops: { update: jest.fn(), findUnique: jest.fn() },
    products: { updateMany: jest.fn(), count: jest.fn() },
    productAnalytics: { findMany: jest.fn() },
    blog: { findMany: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import {
  blockUser,
  getUserDetails,
  promoteUserToSeller,
  updateUser,
} from "../../apps/admin-service/src/controllers/admin/users";
import {
  blockSeller,
  demoteSellerToUser,
  getSellerDetails,
  restoreSeller,
  updateSeller,
} from "../../apps/admin-service/src/controllers/admin/sellers";
import {
  blogAdminAuthorSelect,
  blogAuthorSelect,
  sellerDetailSelect,
  sellerView,
  userDetailSelect,
  userView,
} from "../../packages/libs/user-view";
import { guardSharedDouble } from "../helpers/shared-double-guard";

const db = prisma as any;

const fullUser = (over: Record<string, any> = {}) => ({
  id: "64b000000000000000000001",
  tokenVersion: 7,
  name: "Ada Lovelace",
  email: "ada@example.com",
  password: "$2b$10$hash",
  phone: "+201000000000",
  role: "user",
  avatarId: "64b0000000000000000000aa",
  avatar: { id: "64b0000000000000000000aa", url: "https://cdn.example/ada.png", fileId: "f1" },
  avatarLastChanged: new Date("2026-01-01T00:00:00Z"),
  createdAt: new Date("2026-01-01T00:00:00Z"),
  updatedAt: new Date("2026-02-01T00:00:00Z"),
  isBlocked: false,
  isDeleted: false,
  deletedAt: null,
  blockedAt: null,
  orders: [
    // The snapshot is on the fixture so the absence assertions in getUserDetails can fail: a row
    // that never carried the snapshot satisfies `toBeUndefined()` whether or not the picker strips
    // anything, which is a green for the wrong reason.
    { id: "o1", total: 100, status: "Paid", createdAt: new Date("2026-02-02T00:00:00Z"), paymentIntentId: "pi_secret", shippingAddressSnapshot: { street: "1 Main St" }, stateProjection: { version: 3, moneyState: "refunded" }, stateVersion: 3 },
  ],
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
  shop: {
    id: "64b000000000000000000003",
    name: "Ada's Shop",
    address: "1 Main St",
    category: ["books"],
    bio: "hello",
    ratings: 4,
    createdAt: new Date("2026-01-05T00:00:00Z"),
    followers: [{ id: "f-1" }, { id: "f-2" }],
    products: [
      { id: "p1", title: "Book", category: "books", sale_price: 50, createdAt: new Date("2026-01-06T00:00:00Z"), isDeleted: false, description: "long", images: [] },
    ],
    orders: [
      { id: "o1", total: 100, status: "Paid", isDeleted: false, paymentIntentId: "pi_secret", shippingAddressSnapshot: { street: "1 Main St" } },
      { id: "o2", total: 30, status: "Pending", isDeleted: false },
    ],
  },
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
const viewKeys = (view: Record<string, any>) => Object.keys(view).sort();

// The property the whole change is about: nothing outside the view, ever.
const expectOnlyView = (row: any, view: Record<string, any>) => {
  for (const key of Object.keys(row)) {
    expect(viewKeys(view)).toContain(key);
  }
  for (const secret of ["password", "tokenVersion", "avatarId", "avatarLastChanged"]) {
    expect(row).not.toHaveProperty(secret);
  }
  expect(JSON.stringify(row)).not.toContain("$2b$10$hash");
};
beforeEach(() => {
  jest.clearAllMocks();
  db.users.findMany.mockReset();
  db.users.findUnique.mockReset();
  db.users.update.mockReset();
  db.users.create.mockReset();
  db.sellers.findMany.mockReset();
  db.sellers.findUnique.mockReset();
  db.sellers.findFirst.mockReset();
  db.sellers.update.mockReset();
  db.sellers.create.mockReset();
  db.shops.update.mockReset();
  db.products.updateMany.mockReset();
  db.products.count.mockReset();
  db.productAnalytics.findMany.mockReset();
  db.blog.findMany.mockReset();
});

// The mocked client is created once at module load and never re-created, so its members outlive a
// case, and this file's beforeEach used to clear the calls and install nothing - so every answer a
// case armed was still installed for the case after it. Fourteen of the seventeen members were armed
// that way, and wiring the guard named them one case at a time: the file reds from the second case
// on until each is put back. They are reset here, in the one hook that needs nobody to remember, and
// per the rule they are therefore not watched. The three no case arms - the two counts and
// shops.findUnique - are watched, so a case that starts arming one is caught rather than inherited.
guardSharedDouble("user-view-surfaces client", prisma as any, [
  "users.count",
  "sellers.count",
  "shops.findUnique",
]);


describe("users", () => {
  it("blockUser returns only the mutation view", async () => {
    db.users.update.mockResolvedValue(fullUser({ isBlocked: true }));
    const res = makeRes();
    await blockUser(
      { params: { userId: fullUser().id }, body: { isBlocked: true }, user: { id: "admin-1" } } as any,
      res,
      jest.fn()
    );

    expect(res.statusCode).toBe(200);
    expectOnlyView(res.body.user, userView("adminMutation"));
    expect(keys(res.body.user)).toEqual(viewKeys(userView("adminMutation")));
  });

  it("updateUser returns only the mutation view", async () => {
    db.users.findUnique.mockResolvedValue({ name: "Ada", email: "ada@example.com", role: "user" });
    db.users.update.mockResolvedValue(fullUser({ role: "admin" }));
    const res = makeRes();
    await updateUser(
      { params: { userId: fullUser().id }, body: { name: "Ada", email: "ada@example.com", role: "admin" } } as any,
      res,
      jest.fn()
    );

    expect(res.statusCode).toBe(200);
    expectOnlyView(res.body.user, userView("adminMutation"));
  });

  it("getUserDetails returns the detail view, with the orders picked to their own four columns", async () => {
    db.users.findUnique.mockResolvedValue(fullUser());
    const res = makeRes();
    await getUserDetails({ params: { userId: fullUser().id } } as any, res, jest.fn());

    expect(res.statusCode).toBe(200);
    const user = res.body.user;
    // `ordersSummary` is computed from the picked rows rather than read from
    // one, so it is the single key the response may carry beyond the view.
    // The absence assertions come first, and on a fixture that carries the snapshot, so the
    // failure names the field that leaked rather than a key list: a pass-through picker reds here
    // on `stateProjection` before it reds on the view shape.
    expect(user.orders?.[0]?.stateProjection).toBeUndefined();
    expect(user.orders?.[0]?.stateVersion).toBeUndefined();
    const { ordersSummary, ...columns } = user;
    expectOnlyView(columns, userDetailSelect());
    expect(ordersSummary).toEqual({ paidOrders: 1, paidTotal: 100 });
    // The orders ride inside the user object the panel reads, projected.
    expect(user.orders).toEqual([
      { id: "o1", total: 100, status: "Paid", createdAt: new Date("2026-02-02T00:00:00Z") },
    ]);
    expect(JSON.stringify(user)).not.toContain("pi_secret");
    expect(JSON.stringify(user)).not.toContain("1 Main St");
    // The query and the answer are deliberately no longer the same shape, and this records which
    // way: the query is the view plus the fold snapshot, because the money figure is priced from
    // it, and the answer is the view without it, because the snapshot must not go on the wire.
    // Narrowing the answer back to the query's shape is the defect; widening the query is the fix.
    const querySelect = db.users.findUnique.mock.calls[0][0].select as Record<string, any>;
    expect(querySelect).toEqual({
      ...userDetailSelect(),
      orders: {
        select: {
          ...userDetailSelect().orders.select,
          stateProjection: true,
          stateVersion: true,
        },
      },
    });

    expect(db.users.findUnique.mock.calls[0][0].omit).toBeUndefined();
  });

  it("promoteUserToSeller returns only the seller mutation view", async () => {
    db.users.findUnique.mockResolvedValue(fullUser());
    // The address check is the shared one now: an indexed equality and, on a miss, a probe for a
    // row that predates the field. Neither finds anything here.
    db.sellers.findMany.mockResolvedValue([]);
    db.sellers.findFirst.mockResolvedValue(null);
    db.sellers.create.mockResolvedValue(fullSeller());
    db.users.update.mockResolvedValue(fullUser({ isDeleted: true }));
    const res = makeRes();
    await promoteUserToSeller(
      {
        params: { userId: fullUser().id },
        body: { phone_number: "+201111111111", country: "EG" },
        user: { id: "admin-1" },
      } as any,
      res,
      jest.fn()
    );

    expect(res.statusCode).toBe(200);
    expectOnlyView(res.body.seller, sellerView("adminMutation"));
  });
});

describe("sellers", () => {
  it("blockSeller returns only the mutation view", async () => {
    db.sellers.findUnique.mockResolvedValue(fullSeller());
    db.sellers.update.mockResolvedValue(fullSeller({ isBlocked: true }));
    const res = makeRes();
    await blockSeller({ params: { sellerId: fullSeller().id } } as any, res, jest.fn());

    expect(res.statusCode).toBe(200);
    expectOnlyView(res.body.seller, sellerView("adminMutation"));
  });

  it("updateSeller returns only the mutation view", async () => {
    db.sellers.update.mockResolvedValue(fullSeller({ name: "New Name" }));
    const res = makeRes();
    await updateSeller(
      { params: { sellerId: fullSeller().id }, body: { name: "New Name", email: "owner@example.com" } } as any,
      res,
      jest.fn()
    );

    expect(res.statusCode).toBe(200);
    expectOnlyView(res.body.seller, sellerView("adminMutation"));
  });

  it("demoteSellerToUser returns only the user mutation view", async () => {
    db.sellers.findUnique.mockResolvedValue(fullSeller());
    // Same as the promotion above: the address check goes through the shared read.
    db.users.findMany.mockResolvedValue([]);
    db.users.create.mockResolvedValue(fullUser());
    const res = makeRes();
    await demoteSellerToUser({ params: { sellerId: fullSeller().id } } as any, res, jest.fn());

    expect(res.statusCode).toBe(200);
    expectOnlyView(res.body.user, userView("adminMutation"));
  });

  it("restoreSeller returns only the mutation view", async () => {
    db.sellers.update.mockResolvedValue(fullSeller({ isDeleted: false }));
    db.shops.update.mockResolvedValue({});
    db.products.updateMany.mockResolvedValue({ count: 1 });
    // The restore reads how many products are still hidden after it, so the
    // mock has to answer that query: without it the handler throws and this
    // case would be asserting a status the code never reached.
    db.products.count.mockResolvedValue(0);
    const res = makeRes();
    await restoreSeller({ params: { sellerId: fullSeller().id } } as any, res, jest.fn());

    expect(res.statusCode).toBe(200);
    expectOnlyView(res.body.seller, sellerView("adminMutation"));
    // The query carries the shop only for what the restore reads off it.
    expect(db.sellers.update.mock.calls[0][0].select.shop).toEqual({
      select: { id: true, deletedAt: true },
    });
  });

  it("getSellerDetails returns the detail view and keeps the documents and the shop's orders out", async () => {
    db.sellers.findUnique.mockResolvedValue(fullSeller());
    db.productAnalytics.findMany.mockResolvedValue([{ purchases: 4 }, { purchases: 2 }]);
    const res = makeRes();
    await getSellerDetails({ params: { sellerId: fullSeller().id } } as any, res, jest.fn());

    expect(res.statusCode).toBe(200);
    const seller = res.body.seller;
    expectOnlyView(seller, sellerView("adminDetail"));
    const serialised = JSON.stringify(seller);
    for (const leak of ["id-front.jpg", "id-back.jpg", "selfie.jpg", "contract.jpg", "acct_1", "pi_secret"]) {
      expect(serialised).not.toContain(leak);
    }
    // The totals are still computed from the orders the query fetched.
    expect(res.body.totalShopSales).toBe(100);
    expect(res.body.totalProductValue).toBe(50);
    expect(res.body.totalPurchasesAnalytics).toBe(6);
    // The screen's shop panel keeps the facts and rows it prints.
    expect(seller.shop.products).toHaveLength(1);
    expect(seller.shop.followers).toHaveLength(2);
    expect(seller.shop.orders).toBeUndefined();
  });
});

describe("the blog list's byline", () => {
  it("asks for the admin author view and answers with it", async () => {
    const { getAllBlogsForAdmin } = require("../../apps/blog-service/src/controllers/blog");
    db.blog.findMany.mockResolvedValue([
      {
        id: "b1",
        title: "Post",
        content: "<p>hi</p>",
        author: { id: "s1", name: "Ada", email: "ada@example.com", password: "hash", idFrontImage: "https://cdn.example/id-front.jpg" },
      },
    ]);
    const res = makeRes();
    await getAllBlogsForAdmin({ role: "admin", query: {} } as any, res, jest.fn());

    expect(db.blog.findMany.mock.calls[0][0].include.author.select).toEqual(blogAdminAuthorSelect());
    expect(res.body.data[0].author).toEqual({ id: "s1", name: "Ada", email: "ada@example.com" });
  });
});

describe("no view names a secret", () => {
  const views: Array<[string, Record<string, any>]> = [
    ["userView adminList", userView("adminList")],
    ["userView adminDetail", userView("adminDetail")],
    ["userView adminMutation", userView("adminMutation")],
    ["userDetailSelect", userDetailSelect()],
    ["sellerView adminList", sellerView("adminList")],
    ["sellerView adminDetail", sellerView("adminDetail")],
    ["sellerView adminMutation", sellerView("adminMutation")],
    ["sellerDetailSelect", sellerDetailSelect()],
    ["blogAuthorSelect", blogAuthorSelect()],
    ["blogAdminAuthorSelect", blogAdminAuthorSelect()],
  ];

  it.each(views)("%s names no password and no token version", (_name, view) => {
    for (const secret of ["password", "tokenVersion", "avatarId", "avatarLastChanged"]) {
      expect(Object.keys(view)).not.toContain(secret);
    }
    // And no verification document, at any depth.
    const serialised = JSON.stringify(view);
    for (const document of ["idFrontImage", "idBackImage", "personalImage", "contractSignedImage"]) {
      expect(serialised).not.toContain(document);
    }
  });
});
