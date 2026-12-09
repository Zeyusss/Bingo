// Rows 1316, 1319, 439: the public shop-review list named its reviewers, and their
// account ids, at three depths.
//
// GET /seller/api/get-reviews/:id is the list under a shop's page. It read the
// review row with `include` and the user relation with `avatar: true`, so every
// review came back with the reviewer's userId on the review row, the reviewer's id
// on the user, and the whole images row for the avatar - which carries its own
// userId, the same account id one level further down. Dropping `id` from the user
// select alone would not have closed it.
//
// And it never asked for `isDeleted` or called the mask, so an account that is gone
// read in full here while the product page and the blog said "Deleted user" for the
// same account on the same product. This drives the real handler, because a shape
// assertion on the select would pass while the mask was missing - which is exactly
// the state these rows have been in.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: { get: jest.fn(), del: jest.fn(), set: jest.fn() } }));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => {
  const logger = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() };
  return { createLogger: () => logger };
});
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { shopReviws: { findMany: jest.fn(), count: jest.fn() } },
}));

import fs from "fs";
import path from "path";
import prisma from "@packages/libs/prisma";
import { getShopReviews } from "../../apps/seller-service/src/controllers/seller/reviews";

const db = prisma as any;

const SHOP_ID = "65f1c2a4b3d4e5f60718293a";
const LIVE_REVIEWER = "65f1c2a4b3d4e5f60718293b";
const DELETED_REVIEWER = "65f1c2a4b3d4e5f60718293c";
const LIVE_AVATAR_ROW = "65f1c2a4b3d4e5f60718293d";

const SCHEMA = fs.readFileSync(path.join(__dirname, "../../prisma/schema.prisma"), "utf8");
const modelFields = (model: string): Set<string> => {
  const body = SCHEMA.match(new RegExp(`model ${model} \\{([\\s\\S]*?)\\n\\}`));
  if (!body) throw new Error(`model ${model} not found in schema.prisma`);
  const fields = new Set<string>();
  for (const line of body[1].split("\n")) {
    const m = line.trim().match(/^([A-Za-z_][A-Za-z0-9_]*)\s+\S/);
    if (m && !line.trim().startsWith("//") && !line.trim().startsWith("@")) fields.add(m[1]);
  }
  return fields;
};
const REVIEW_FIELDS = modelFields("shopReviws");
const USER_FIELDS = modelFields("users");
const IMAGE_FIELDS = modelFields("images");

const liveReview = {
  id: "r-live",
  rating: 5,
  reviews: "packed carefully, arrived early",
  createdAt: new Date("2026-11-20T10:00:00Z"),
  hidden: false,
  hiddenAt: null,
  hiddenReason: null,
  userId: LIVE_REVIEWER,
  user: {
    id: LIVE_REVIEWER,
    name: "Nour",
    isDeleted: false,
    avatar: { id: LIVE_AVATAR_ROW, url: "https://cdn.test/nour.png", file_id: "kit-1", userId: LIVE_REVIEWER },
  },
};

const deletedReview = {
  id: "r-deleted",
  rating: 3,
  reviews: "the shop answered my question the same day",
  createdAt: new Date("2026-11-19T10:00:00Z"),
  hidden: false,
  hiddenAt: null,
  hiddenReason: null,
  userId: DELETED_REVIEWER,
  user: {
    id: DELETED_REVIEWER,
    name: "Yara Fouad",
    isDeleted: true,
    avatar: { id: "img-deleted", url: "https://cdn.test/yara.png", file_id: "kit-2", userId: DELETED_REVIEWER },
  },
};

const ROWS = [liveReview, deletedReview];

// Prisma returns only the selected fields, and a relation select is applied to the
// related row. A key the model does not have is refused, so the fake cannot agree
// with a select the database would reject.
const assertKnownFields = (select: Record<string, any>, model: Set<string>, where: string) => {
  for (const key of Object.keys(select)) {
    if (!model.has(key)) throw new Error(`Unknown field '${key}' in select on ${where}`);
  }
};

const applySelect = (row: any, select: any, model: Set<string>, label: string) => {
  assertKnownFields(select, model, label);
  const out: any = {};
  for (const key of Object.keys(select)) {
    const spec = select[key];
    if (spec === true) out[key] = row[key];
    else if (spec && typeof spec === "object" && spec.select) {
      out[key] = row[key]
        ? applySelect(row[key], spec.select, key === "user" ? USER_FIELDS : IMAGE_FIELDS, label + "." + key)
        : row[key];
    }
  }
  return out;
};

const installFake = () => {
  db.shopReviws.findMany.mockImplementation(async (args: any) => {
    if (args?.include && !args?.select) return ROWS.map((r) => ({ ...r }));
    return ROWS.map((r) => applySelect(r, args.select, REVIEW_FIELDS, "shopReviws"));
  });
  db.shopReviws.count.mockResolvedValue(ROWS.length);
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

const callList = async () => {
  const req: any = { params: { id: SHOP_ID }, query: {} };
  const res = makeRes();
  await getShopReviews(req, res, jest.fn());
  return res;
};

describe("GET /seller/api/get-reviews/:id", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    installFake();
  });

  it("says Deleted user for an account that is gone, with no picture of it", async () => {
    const res = await callList();
    const deleted = res.body.reviews.find((r: any) => r.id === deletedReview.id);
    expect(deleted.user.name).toBe("Deleted user");
    expect(deleted.user.avatar).toBeNull();
    // The review itself stays: it is part of the shop's history.
    expect(deleted.reviews).toBe(deletedReview.reviews);
    expect(deleted.rating).toBe(3);
    // A live account is untouched.
    const live = res.body.reviews.find((r: any) => r.id === liveReview.id);
    expect(live.user.name).toBe("Nour");
    expect(live.user.avatar).toEqual({ url: "https://cdn.test/nour.png" });
  });

  it("names no reviewer account id at any depth, live or deleted", async () => {
    const res = await callList();
    // Positive control. Without it this case passes on an empty payload, because a
    // body that carries no reviews names no account either. Emptying the fake is
    // what showed it: the assertion stayed green until these ids were pinned.
    expect(res.body.reviews.map((r: any) => r.id)).toEqual([liveReview.id, deletedReview.id]);
    const body = JSON.stringify(res.body);
    for (const id of [LIVE_REVIEWER, DELETED_REVIEWER, LIVE_AVATAR_ROW, "img-deleted"]) {
      expect(body).not.toContain(id);
    }
    // The images row's own userId was the depth that made this leak survive
    // dropping `id` from the user select.
    expect(body).not.toContain('"userId"');
    expect(body).not.toContain('"file_id"');
  });

  it("asks for the shape the product page's review read asks for", async () => {
    await callList();
    const args = db.shopReviws.findMany.mock.calls[0][0];
    expect(args.include).toBeUndefined();
    expect(Object.keys(args.select).every((k) => REVIEW_FIELDS.has(k))).toBe(true);
    expect(Object.keys(args.select)).not.toContain("userId");
    expect(Object.keys(args.select)).not.toContain("hiddenReason");
    expect(args.select.user.select).toEqual({
      name: true,
      avatar: { select: { url: true } },
      isDeleted: true,
    });
  });
});
