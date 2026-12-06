// Row 372: the public shop-visibility rule is not applied in
// recommendation-service at all.
//
// The service feeds the buyer's homepage from the same catalogue the product
// service serves, and every other public surface filters it through
// visibleShopIds - a verified seller, not blocked, not deleted. This spec drives
// the handler against a fake that evaluates the `where` it emits, so a hidden
// shop's products coming back is a failure here rather than a name on a
// homepage. It asserts both halves: the query carries the shop filter, and the
// rows that come back honour it.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: require("./support/fake-recommendation-catalogue").prismaFake(),
}));

import { getRecommendedProducts } from "../../apps/recommendation-service/src/controllers/recommendation";
import { visibleShopIds as sharedVisibleShopIds } from "@packages/libs/mongo/shop-visibility";
import { visibleShopIds as productServiceVisibleShopIds } from "../../apps/product-service/src/utils/shop-visibility";
import { reset, state } from "./support/fake-recommendation-catalogue";

const next = jest.fn();
const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const body = (res: any) => res.json.mock.calls[0][0];
const ids = (res: any) => body(res).recommendations.map((row: any) => row.id);
const shopIdsIn = (where: any) => where?.shopId?.in;

const seedCatalogue = () => {
  state.sellers = [
    { id: "seller-live", isVerified: true, isBlocked: false, isDeleted: false },
    // A blocked seller keeps their shop row; the platform hides it.
    { id: "seller-blocked", isVerified: true, isBlocked: true, isDeleted: false },
    // Never verified: signed up, uploaded nothing, has products anyway.
    { id: "seller-unverified", isVerified: false, isBlocked: false, isDeleted: false },
    { id: "seller-deleted", isVerified: true, isBlocked: false, isDeleted: true },
  ];
  state.shops = [
    { id: "shop-live", sellerId: "seller-live", name: "Live shop" },
    { id: "shop-blocked", sellerId: "seller-blocked", name: "Blocked shop" },
    { id: "shop-unverified", sellerId: "seller-unverified", name: "Unverified shop" },
    { id: "shop-deleted-seller", sellerId: "seller-deleted", name: "Deleted seller's shop" },
  ];
  state.products = [
    { id: "p-live", shopId: "shop-live", category: "Pottery", ratings: 0, status: "Active", createdAt: 100 },
    { id: "p-blocked", shopId: "shop-blocked", category: "Pottery", ratings: 5, status: "Active", createdAt: 200 },
    { id: "p-unverified", shopId: "shop-unverified", category: "Pottery", ratings: 5, status: "Active", createdAt: 300 },
    { id: "p-deleted-seller", shopId: "shop-deleted-seller", category: "Pottery", ratings: 5, status: "Active", createdAt: 400 },
    { id: "p-live-new", shopId: "shop-live", category: "Pottery", ratings: 0, status: "Active", createdAt: 500 },
  ];
};

const hiddenProductIds = ["p-blocked", "p-unverified", "p-deleted-seller"];

beforeEach(() => {
  jest.clearAllMocks();
  reset();
  seedCatalogue();
});

describe("row 372: the recommendation shelf is limited to visible shops", () => {
  it("is the product service's rule, not a second copy of it", () => {
    // One implementation, imported twice: the module the product service reads
    // through is the shared one, so the two surfaces cannot drift.
    expect(productServiceVisibleShopIds).toBe(sharedVisibleShopIds);
  });

  it("the fallback for a buyer with no analytics row hides a blocked shop's products", async () => {
    const res = makeRes();
    await getRecommendedProducts({ user: { id: "user-1" } } as any, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(ids(res)).toEqual(["p-live-new", "p-live"]);
    expect(shopIdsIn(state.productQueries[0].where)).toEqual(["shop-live"]);
  });

  it("the cached shelf drops a product whose shop was blocked after it was cached", async () => {
    state.analytics = {
      userId: "user-1",
      actions: [],
      recommendations: ["p-live", "p-blocked", "p-unverified"],
      lastTrained: new Date(),
    };
    const res = makeRes();
    await getRecommendedProducts({ user: { id: "user-1" } } as any, res, next);

    expect(ids(res)).toEqual(["p-live"]);
    expect(shopIdsIn(state.productQueries[0].where)).toEqual(["shop-live"]);
  });

  it("the low-activity fallback hides them too", async () => {
    state.analytics = {
      userId: "user-1",
      actions: [{ productId: "p-live", action: "product_view" }],
      recommendations: [],
      lastTrained: new Date(0),
    };
    const res = makeRes();
    await getRecommendedProducts({ user: { id: "user-1" } } as any, res, next);

    expect(ids(res)).toEqual(["p-live-new", "p-live"]);
    expect(shopIdsIn(state.productQueries[0].where)).toEqual(["shop-live"]);
  });

  it("the computed shelf neither scores nor returns a hidden shop's products", async () => {
    state.analytics = {
      userId: "user-1",
      actions: Array.from({ length: 10 }, () => ({ productId: "p-live", action: "product_view" })),
      recommendations: [],
      lastTrained: new Date(0),
    };
    const res = makeRes();
    await getRecommendedProducts({ user: { id: "user-1" } } as any, res, next);

    // Both reads of this branch - the candidates that get scored and the re-read
    // of the ids that come back - carry the same filter.
    expect(state.productQueries).toHaveLength(2);
    for (const query of state.productQueries) {
      expect(shopIdsIn(query.where)).toEqual(["shop-live"]);
    }

    const returned = ids(res);
    expect(returned).toContain("p-live-new");
    for (const hidden of hiddenProductIds) expect(returned).not.toContain(hidden);
  });
});
