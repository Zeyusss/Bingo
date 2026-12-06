// Two public reads in seller-service that leaked or overreached.
//
// 156: GET /seller/api/get-seller/:id is the storefront read anyone can call.
// It returned the shop's five newest reviews with no PUBLIC_REVIEW_WHERE and
// spread the whole review row, so a review an admin had hidden came back with
// its text, hidden:true, hiddenAt, hiddenReason and the reviewer's userId. The
// response also spread the whole shops row, sellerId included, and answered 201
// to a GET.
//
// 157: POST /seller/api/track-visitor is auth only. Its counter answers "how
// many buyers opened this shop", so it takes a buyer account now.
//
// The fake below applies the `where` and the `select` the way Prisma does, so
// dropping either from the handler fails the behavioural test rather than
// passing on a mock that hands back the row regardless.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: { get: jest.fn(), del: jest.fn(), set: jest.fn() } }));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => {
  const logger = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() };
  return { createLogger: () => logger };
});
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    shops: { findFirst: jest.fn() },
    followers: { count: jest.fn() },
    products: { count: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import { getSellerInfo } from "../../apps/seller-service/src/controllers/seller/shop";

const db = prisma as any;

const SHOP_ID = "65f1c2a4b3d4e5f60718293a";
const VISIBLE_REVIEWER = "65f1c2a4b3d4e5f60718293b";
const HIDDEN_REVIEWER = "65f1c2a4b3d4e5f60718293c";
const HIDDEN_TEXT = "the parcel arrived crushed and the seller blamed me";
const HIDDEN_REASON = "abusive language, hidden by admin on report";

const visibleReview = {
  id: "r-visible",
  rating: 5,
  comment: "packed carefully, arrived early",
  createdAt: new Date("2026-11-20T10:00:00Z"),
  hidden: false,
  hiddenAt: null,
  hiddenReason: null,
  userId: VISIBLE_REVIEWER,
  user: { id: VISIBLE_REVIEWER, name: "Nour", avatar: { id: "a1", url: "https://cdn.test/nour.png" } },
};

const hiddenReview = {
  id: "r-hidden",
  rating: 1,
  comment: HIDDEN_TEXT,
  createdAt: new Date("2026-11-21T10:00:00Z"),
  hidden: true,
  hiddenAt: new Date("2026-11-22T09:00:00Z"),
  hiddenReason: HIDDEN_REASON,
  userId: HIDDEN_REVIEWER,
  user: { id: HIDDEN_REVIEWER, name: "Hidden Reviewer", avatar: { id: "a2", url: "https://cdn.test/x.png" } },
};

const shopRow = {
  id: SHOP_ID,
  slug: "nour-crafts",
  name: "Nour Crafts",
  bio: "handmade things",
  sellerId: "65f1c2a4b3d4e5f60718293d",
  isDeleted: false,
  avatar: { id: "a0", url: "https://cdn.test/shop.png" },
  coverBanner: null,
};

// Prisma-side filtering, as a real mongod would do it with these arguments.
const applyReviewWhere = (reviews: any[], where: any) => {
  if (!where) return reviews;
  return reviews.filter((r) => {
    if (where.hidden && where.hidden.not === true) return r.hidden !== true;
    return true;
  });
};

// Prisma returns only the selected fields. Mimic that, so a handler that keeps
// its `select` cannot be credited for a field it did not ask for.
const applyReviewSelect = (review: any, select: any) => {
  if (!select) return { ...review };
  const out: any = {};
  for (const key of Object.keys(select)) {
    if (select[key] === true) out[key] = review[key];
    else if (select[key] && typeof select[key] === "object" && select[key].select) {
      out[key] = review[key] ? applyReviewSelect(review[key], select[key].select) : review[key];
    }
  }
  return out;
};

const installFake = () => {
  db.shops.findFirst.mockImplementation(async (args: any) => {
    const select = args?.select;
    if (!select) return { ...shopRow };
    const base: any = {};
    for (const key of Object.keys(select)) {
      if (key === "reviews") continue;
      if (select[key] === true) base[key] = (shopRow as any)[key];
    }
    base.reviews = applyReviewWhere([visibleReview, hiddenReview], select.reviews?.where).map((r) =>
      applyReviewSelect(r, select.reviews?.select),
    );
    return base;
  });
  db.followers.count.mockResolvedValue(3);
  db.products.count.mockResolvedValue(7);
};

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

const callGetSellerInfo = async () => {
  const req: any = { params: { id: SHOP_ID }, query: {} };
  const res = makeRes();
  await getSellerInfo(req, res, jest.fn());
  return res;
};

describe("GET /seller/api/get-seller/:id", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    installFake();
  });

  it("does not return a review an admin hid", async () => {
    const res = await callGetSellerInfo();
    const body = JSON.stringify(res.body);

    expect(body).not.toContain(HIDDEN_TEXT);
    expect(body).not.toContain(HIDDEN_REASON);
    expect(body).not.toContain(HIDDEN_REVIEWER);
    expect(body).not.toContain("hiddenReason");
    expect(body).not.toContain('"hidden"');
    // The visible review is still there, with its reviewer, so the filter did
    // not simply empty the list.
    expect(res.body.shop.reviews).toHaveLength(1);
    expect(res.body.shop.reviews[0].comment).toBe(visibleReview.comment);
    expect(res.body.shop.reviews[0].user.name).toBe("Nour");
  });

  it("asks the database for public reviews only, with an explicit field list", async () => {
    await callGetSellerInfo();
    const args = db.shops.findFirst.mock.calls[0][0];
    expect(args.select.reviews.where).toEqual({ hidden: { not: true } });
    expect(args.select.reviews.select).toBeDefined();
    expect(args.select.reviews.include).toBeUndefined();
    const selected = Object.keys(args.select.reviews.select);
    expect(selected).not.toContain("hidden");
    expect(selected).not.toContain("hiddenAt");
    expect(selected).not.toContain("hiddenReason");
    expect(selected).not.toContain("userId");
  });

  it("returns an explicit shop shape, not the whole row, and answers 200", async () => {
    const res = await callGetSellerInfo();
    expect(res.statusCode).toBe(200);
    // Internal columns stay out of a public read.
    expect(res.body.shop).not.toHaveProperty("isDeleted");
    expect(res.body.shop).not.toHaveProperty("deletedAt");
    expect(res.body.shop.name).toBe("Nour Crafts");
    const args = db.shops.findFirst.mock.calls[0][0];
    expect(Object.keys(args.select)).not.toContain("isDeleted");
    expect(Object.keys(args.select)).not.toContain("deletedAt");
  });
});

describe("POST /seller/api/track-visitor", () => {
  it("mounts the user-account guard before the handler", () => {
    // The counter answers "how many buyers opened this shop". Auth alone let any
    // signed-in account, a seller included, add a unique-visitor row to any
    // shop. hasUserAccount refuses a request with no buyer account.
    const fs = require("fs");
    const path = require("path");
    const source = fs.readFileSync(
      path.join(__dirname, "../../apps/seller-service/src/routes/seller.routes.ts"),
      "utf8",
    );
    const route = source.match(/router\.post\(\s*"\/track-visitor",[\s\S]*?\);/);
    expect(route).not.toBeNull();
    expect(route![0]).toContain("hasUserAccount");
  });
});
