// Two public reads in seller-service that leaked or overreached.
//
// 156: GET /seller/api/get-seller/:id is the storefront read anyone can call.
// It returned the shop's five newest reviews with no PUBLIC_REVIEW_WHERE and
// spread the whole review row, so a review an admin had hidden came back with
// its text, hidden:true, hiddenAt, hiddenReason and the reviewer's userId. The
// response also spread the whole shops row and answered 201 to a GET.
//
// 157: POST /seller/api/track-visitor is auth only. It now requires a buyer
// account as well.
//
// The fake here is deliberately strict: it rejects any field name the Prisma
// model does not have, reading the field list out of prisma/schema.prisma. A
// hand-written fake that accepts anything is what let a `comment` key on
// shopReviws pass a green suite and 500 every shop page in a live drive.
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

import fs from "fs";
import path from "path";
import prisma from "@packages/libs/prisma";
import { getSellerInfo } from "../../apps/seller-service/src/controllers/seller/shop";

const db = prisma as any;

const SHOP_ID = "65f1c2a4b3d4e5f60718293a";
const VISIBLE_REVIEWER = "65f1c2a4b3d4e5f60718293b";
const HIDDEN_REVIEWER = "65f1c2a4b3d4e5f60718293c";
const LEGACY_REVIEWER = "65f1c2a4b3d4e5f60718293e";
const HIDDEN_TEXT = "the parcel arrived crushed and the seller blamed me";
const HIDDEN_REASON = "abusive language, hidden by admin on report";

// Model field lists straight from the schema, so the fake and the assertions
// below cannot invent a field.
const SCHEMA = fs.readFileSync(path.join(__dirname, "../../prisma/schema.prisma"), "utf8");
const modelFields = (model: string): Set<string> => {
  const body = SCHEMA.match(new RegExp(`model ${model} \\{([\\s\\S]*?)\\n\\}`));
  if (!body) throw new Error(`model ${model} not found in schema.prisma`);
  const fields = new Set<string>();
  for (const line of body[1].split("\n")) {
    const m = line.trim().match(/^([A-Za-z_][A-Za-z0-9_]*)\s+\S/);
    if (m && !line.trim().startsWith("//") && !line.trim().startsWith("@@")) fields.add(m[1]);
  }
  return fields;
};
const SHOP_FIELDS = modelFields("shops");
const REVIEW_FIELDS = modelFields("shopReviws");
const USER_FIELDS = modelFields("users");
const IMAGE_FIELDS = modelFields("images");

const assertKnownFields = (select: Record<string, any>, model: Set<string>, where: string) => {
  for (const key of Object.keys(select)) {
    if (!model.has(key)) throw new Error(`Unknown field '${key}' in select on ${where}`);
  }
};

const visibleReview = {
  id: "r-visible",
  rating: 5,
  reviews: "packed carefully, arrived early",
  createdAt: new Date("2026-11-20T10:00:00Z"),
  hidden: false,
  hiddenAt: null,
  hiddenReason: null,
  userId: VISIBLE_REVIEWER,
  user: { id: VISIBLE_REVIEWER, name: "Nour", avatar: { id: "a1", url: "https://cdn.test/nour.png", file_id: "kit-1" } },
};

const hiddenReview = {
  id: "r-hidden",
  rating: 1,
  reviews: HIDDEN_TEXT,
  createdAt: new Date("2026-11-21T10:00:00Z"),
  hidden: true,
  hiddenAt: new Date("2026-11-22T09:00:00Z"),
  hiddenReason: HIDDEN_REASON,
  userId: HIDDEN_REVIEWER,
  user: { id: HIDDEN_REVIEWER, name: "Hidden Reviewer", avatar: { id: "a2", url: "https://cdn.test/x.png", file_id: "kit-2" } },
};

// A review written before the hidden column existed: no hidden field at all.
const legacyReview = {
  id: "r-legacy",
  rating: 4,
  reviews: "old review, written before moderation existed",
  createdAt: new Date("2025-01-05T10:00:00Z"),
  userId: LEGACY_REVIEWER,
  user: { id: LEGACY_REVIEWER, name: "Omar", avatar: null },
};

// Row 1319: the same account that reads "Deleted user" on a product page read in
// full on the shop's page, because this read never asked for `isDeleted` and never
// called the mask.
const DELETED_REVIEWER = "65f1c2a4b3d4e5f60718293f";
const deletedReview = {
  id: "r-deleted",
  rating: 3,
  reviews: "answered my question the same day",
  createdAt: new Date("2026-11-23T10:00:00Z"),
  hidden: false,
  hiddenAt: null,
  hiddenReason: null,
  userId: DELETED_REVIEWER,
  user: {
    id: DELETED_REVIEWER,
    name: "Yara Fouad",
    isDeleted: true,
    avatar: { id: "a3", url: "https://cdn.test/yara.png", file_id: "kit-3" },
  },
};

const shopRow = {
  id: SHOP_ID,
  slug: "nour-crafts",
  name: "Nour Crafts",
  bio: "handmade things",
  sellerId: "65f1c2a4b3d4e5f60718293d",
  isDeleted: false,
  deletedAt: null,
  updatedAt: new Date("2026-11-01T00:00:00Z"),
  avatar: { id: "a0", url: "https://cdn.test/shop.png", file_id: "kit-0" },
  coverBanner: null,
};

// The review filter as Mongo would apply it, both arms included.
const matchesWhere = (review: any, where: any): boolean => {
  if (!where) return true;
  const arms: any[] = where.OR ? where.OR : [where];
  return arms.some((arm) => {
    if (arm.hidden === undefined) return true;
    if (arm.hidden.isSet === false) return !("hidden" in review);
    if (arm.hidden.not === true) return review.hidden !== true;
    return true;
  });
};

// Prisma returns only the selected fields; a relation select is applied to the
// related row. Mimic that, and refuse a key the model does not have.
const applySelect = (row: any, select: any, model: Set<string>, label: string) => {
  if (!select) return { ...row };
  assertKnownFields(select, model, label);
  const out: any = {};
  for (const key of Object.keys(select)) {
    const spec = select[key];
    if (spec === true) out[key] = row[key];
    else if (spec && typeof spec === "object" && spec.select) {
      out[key] = row[key] ? applySelect(row[key], spec.select, key === "user" ? USER_FIELDS : IMAGE_FIELDS, label + "." + key) : row[key];
    }
  }
  return out;
};

const installFake = () => {
  db.shops.findFirst.mockImplementation(async (args: any) => {
    const select = args?.select;
    if (!select) return { ...shopRow };
    assertKnownFields(select, SHOP_FIELDS, "shops");
    const base: any = {};
    for (const key of Object.keys(select)) {
      if (key === "reviews") continue;
      const spec = select[key];
      if (spec === true) base[key] = (shopRow as any)[key];
      else if (spec && typeof spec === "object" && spec.select) {
        base[key] = (shopRow as any)[key] ? applySelect((shopRow as any)[key], spec.select, IMAGE_FIELDS, "shops." + key) : null;
      }
    }
    base.reviews = [visibleReview, hiddenReview, legacyReview, deletedReview]
      .filter((r) => matchesWhere(r, select.reviews?.where))
      .map((r) => applySelect(r, select.reviews?.select, REVIEW_FIELDS, "shopReviws"));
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

const callGetSellerInfo = async (idOrSlug: string = SHOP_ID) => {
  const req: any = { params: { id: idOrSlug }, query: {} };
  const res = makeRes();
  await getSellerInfo(req, res, jest.fn());
  return res;
};

describe("GET /seller/api/get-seller/:id", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    installFake();
  });

  it("does not return the reviewer id in the public HTTP response", async () => {
    const res = await callGetSellerInfo();
    const payload = res.body;
    const review = payload.shop.reviews.find((r: any) => r.id === visibleReview.id);
    expect(payload.success).toBe(true);
    expect(review.user).toEqual({ name: "Nour", avatar: "https://cdn.test/nour.png" });
    expect(JSON.stringify(payload)).not.toContain(VISIBLE_REVIEWER);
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
    expect(res.body.shop.reviews.map((r: any) => r.id)).toContain(visibleReview.id);
    expect(res.body.shop.reviews.find((r: any) => r.id === visibleReview.id).reviews).toBe(visibleReview.reviews);
    expect(res.body.shop.reviews.find((r: any) => r.id === visibleReview.id).user.name).toBe("Nour");
  });

  it("returns a review written before the hidden column existed", async () => {
    // Absent `hidden` means visible. On Mongo a bare `hidden: { not: true }`
    // does not match such a row, so every pre-moderation review was invisible.
    const res = await callGetSellerInfo();
    const legacy = res.body.shop.reviews.find((r: any) => r.id === legacyReview.id);
    expect(legacy).toBeDefined();
    expect(legacy.reviews).toBe(legacyReview.reviews);
  });

  it("asks the database for public reviews only, with field names the model has", async () => {
    await callGetSellerInfo();
    const args = db.shops.findFirst.mock.calls[0][0];
    const reviewSelect = args.select.reviews.select;
    expect(args.select.reviews.where).toEqual({
      OR: [{ hidden: { not: true } }, { hidden: { isSet: false } }],
    });
    expect(args.select.reviews.include).toBeUndefined();
    // Checked against prisma/schema.prisma, not against the fixture.
    expect(Object.keys(reviewSelect).every((k) => REVIEW_FIELDS.has(k))).toBe(true);
    expect(Object.keys(reviewSelect)).not.toContain("hidden");
    expect(Object.keys(reviewSelect)).not.toContain("hiddenAt");
    expect(Object.keys(reviewSelect)).not.toContain("hiddenReason");
    expect(Object.keys(reviewSelect)).not.toContain("userId");
    expect(Object.keys(args.select).every((k) => SHOP_FIELDS.has(k))).toBe(true);
  });

  it("says Deleted user for a reviewer whose account is gone", async () => {
    const res = await callGetSellerInfo();
    const masked = res.body.shop.reviews.find((r: any) => r.id === deletedReview.id);
    expect(masked.user.name).toBe("Deleted user");
    // No picture of the person either: the mask runs after the page's avatar
    // default, so a masked reviewer does not get the placeholder in their place.
    expect(masked.user.avatar).toBeNull();
    // The review itself stays, because it is part of the shop's history.
    expect(masked.reviews).toBe(deletedReview.reviews);
    expect(JSON.stringify(res.body)).not.toContain(DELETED_REVIEWER);
  });

  it("does not select or serialize the reviewer account id", async () => {
    const res = await callGetSellerInfo();
    // Positive control: an empty review list names no account either, so pin the
    // reviews that should be here before asserting what they leave out.
    expect(res.body.shop.reviews.map((r: any) => r.id)).toEqual(
      expect.arrayContaining([visibleReview.id, legacyReview.id])
    );
    const reviewSelect = db.shops.findFirst.mock.calls[0][0].select.reviews.select;
    expect(reviewSelect.user.select).not.toHaveProperty("id");
    expect(reviewSelect.user.select.avatar).toEqual({ select: { url: true } });
    expect(JSON.stringify(res.body)).not.toContain(VISIBLE_REVIEWER);
    expect(res.body.shop.reviews.some((r: any) => r.user.id)).toBe(false);
  });

  it("selects only id and url for the shop avatar, not the whole image row", async () => {
    const res = await callGetSellerInfo();
    const args = db.shops.findFirst.mock.calls[0][0];
    expect(args.select.avatar).toEqual({ select: { id: true, url: true } });
    // The handler flattens the avatar to its url; the ImageKit file_id, which is
    // the handle used for deletes, must not reach the response.
    expect(res.body.shop.avatar).toBe(shopRow.avatar.url);
    expect(JSON.stringify(res.body)).not.toContain("kit-0");
  });

  it("returns an explicit shop shape, not the whole row, and answers 200", async () => {
    const res = await callGetSellerInfo();
    expect(res.statusCode).toBe(200);
    expect(res.body.shop).not.toHaveProperty("isDeleted");
    expect(res.body.shop).not.toHaveProperty("deletedAt");
    expect(res.body.shop).not.toHaveProperty("updatedAt");
    expect(res.body.shop.name).toBe("Nour Crafts");
  });

  it("answers 200 for a slug as well as an id", async () => {
    const res = await callGetSellerInfo("nour-crafts");
    expect(res.statusCode).toBe(200);
    // Membership, not index: the not-deleted clause now heads the AND list, and
    // what this pins is that the slug reached the lookup as a clause of it.
    expect(db.shops.findFirst.mock.calls[0][0].where.AND).toContainEqual({ slug: "nour-crafts" });
  });
});

describe("the strictness guard itself", () => {
  it("reads the model field lists from the schema", () => {
    // If this parse ever goes empty, the checks above stop meaning anything.
    expect(REVIEW_FIELDS.has("reviews")).toBe(true);
    expect(REVIEW_FIELDS.has("hidden")).toBe(true);
    expect(REVIEW_FIELDS.has("comment")).toBe(false);
    expect(SHOP_FIELDS.has("sellerId")).toBe(true);
    expect(SHOP_FIELDS.has("isDeleted")).toBe(true);
  });
});

describe("POST /seller/api/track-visitor", () => {
  it("mounts the user-account guard before the handler", () => {
    const source = fs.readFileSync(
      path.join(__dirname, "../../apps/seller-service/src/routes/seller.routes.ts"),
      "utf8",
    );
    const route = source.match(/router\.post\(\s*"\/track-visitor",[\s\S]*?\);/);
    expect(route).not.toBeNull();
    expect(route![0]).toContain("hasUserAccount");
  });
});
