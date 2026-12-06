// Row 430: a cache that resolves to nothing served the generic shelf for three
// hours.
//
// The cached branch is taken on `hoursDiff < 3 && recommendations.length > 0`,
// so it is the *ids* that keep it alive, not the products they resolve to. When
// every stored id has been delisted or its shop hidden, the read returns no rows
// and the branch answered with the newest products - the fallback - for the rest
// of the window, without recomputing. A buyer whose activity would produce a
// real shelf today was shown the same generic one until the stamp expired.
//
// The fake is the catalogue fake: it evaluates the `where` the handler emits, so
// "the stored ids no longer resolve" is a property of the seeded catalogue
// rather than of a mock's return value.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: require("./support/fake-recommendation-catalogue").prismaFake(),
}));

import { getRecommendedProducts } from "../../apps/recommendation-service/src/controllers/recommendation";
import { reset, state } from "./support/fake-recommendation-catalogue";

const next = jest.fn();
const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const ids = (res: any) => res.json.mock.calls[0][0].recommendations.map((row: any) => row.id);

const seedCatalogue = () => {
  state.sellers = [{ id: "seller-live", isVerified: true, isBlocked: false, isDeleted: false }];
  state.shops = [
    { id: "shop-live", sellerId: "seller-live", name: "Live shop" },
    { id: "shop-other", sellerId: "seller-live", name: "Second shop" },
  ];
  state.products = [
    { id: "p-seed", shopId: "shop-live", category: "Pottery", ratings: 0, status: "Active", createdAt: 100 },
    // Scores 20 for a buyer who viewed p-seed: the category and the shop.
    { id: "p-best", shopId: "shop-live", category: "Pottery", ratings: 0, status: "Active", createdAt: 300 },
    { id: "p-mid", shopId: "shop-other", category: "Pottery", ratings: 0, status: "Active", createdAt: 400 },
    // The newest active product, so it leads the generic fallback shelf.
    { id: "p-low", shopId: "shop-other", category: "Jewelry", ratings: 0, status: "Active", createdAt: 500 },
    // What the cache holds: a product that has since been delisted.
    { id: "p-delisted", shopId: "shop-live", category: "Pottery", ratings: 0, status: "Draft", createdAt: 900 },
  ];
};

const tenViewsOfSeed = () =>
  Array.from({ length: 10 }, () => ({ productId: "p-seed", action: "product_view" }));

beforeEach(() => {
  jest.clearAllMocks();
  reset();
  seedCatalogue();
});

describe("row 430: a cache that resolves to nothing is recomputed, not served", () => {
  it("recomputes when every stored id has been delisted, instead of serving the generic shelf", async () => {
    state.analytics = {
      userId: "user-1",
      actions: tenViewsOfSeed(),
      recommendations: ["p-delisted"],
      lastTrained: new Date(),
    };
    const res = makeRes();
    await getRecommendedProducts({ user: { id: "user-1" } } as any, res, next);

    // The scored shelf, not the newest-first fallback.
    expect(ids(res)[0]).toBe("p-best");
    // And the cache was rewritten, so the next request is served from it.
    expect(state.analyticsWrites).toHaveLength(1);
    expect(state.analyticsWrites[0].data.recommendations[0]).toBe("p-best");
  });

  it("still serves a cache whose ids are live, without recomputing", async () => {
    state.analytics = {
      userId: "user-1",
      actions: tenViewsOfSeed(),
      recommendations: ["p-mid", "p-best"],
      lastTrained: new Date(),
    };
    const res = makeRes();
    await getRecommendedProducts({ user: { id: "user-1" } } as any, res, next);

    expect(ids(res)).toEqual(["p-mid", "p-best"]);
    expect(state.analyticsWrites).toHaveLength(0);
  });
});
