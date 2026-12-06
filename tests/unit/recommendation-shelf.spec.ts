// Rows 370, 371 and 373: three ways the shelf answers wrong while every branch
// of the handler looks like it worked.
//
// 370 - the score order is thrown away by the re-read, so the shelf is unranked.
// 371 - a computation that yields nothing answers with an empty list, while the
//       low-activity branch answers with the newest products.
// 373 - a cache write that finds the analytics row gone turns a shelf that was
//       already computed into a 500.
//
// The fake is the same one row 372's spec uses: it evaluates the `where` the
// handler emits against a seeded catalogue, and returns rows in the order the
// database would (newest first) rather than in the order the handler wants.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: require("./support/fake-recommendation-catalogue").prismaFake(),
}));

import { getRecommendedProducts } from "../../apps/recommendation-service/src/controllers/recommendation";
import { inRankedOrder } from "../../apps/recommendation-service/src/utils/rank-order";
import { reset, state } from "./support/fake-recommendation-catalogue";

const next = jest.fn();
const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const ids = (res: any) => res.json.mock.calls[0][0].recommendations.map((row: any) => row.id);

// One live seller with two live shops. Every product is Active, so nothing here
// is dropped by the visibility or status filters: the only thing that decides
// the order is the score.
const seedCatalogue = () => {
  state.sellers = [{ id: "seller-live", isVerified: true, isBlocked: false, isDeleted: false }];
  state.shops = [
    { id: "shop-live", sellerId: "seller-live", name: "Live shop" },
    { id: "shop-other", sellerId: "seller-live", name: "Second shop" },
  ];
  state.products = [
    // The product the buyer viewed ten times: never recommended back.
    { id: "p-seed", shopId: "shop-live", category: "Pottery", ratings: 0, status: "Active", createdAt: 100 },
    // Scores 20: the whole Pottery category (10) plus the whole shop (10).
    { id: "p-best", shopId: "shop-live", category: "Pottery", ratings: 0, status: "Active", createdAt: 300 },
    // Scores 10: the category only.
    { id: "p-mid", shopId: "shop-other", category: "Pottery", ratings: 0, status: "Active", createdAt: 400 },
    // Scores 0: neither.
    { id: "p-low", shopId: "shop-other", category: "Jewelry", ratings: 0, status: "Active", createdAt: 500 },
  ];
};

const tenViewsOfSeed = () =>
  Array.from({ length: 10 }, () => ({ productId: "p-seed", action: "product_view" }));

// What the database hands back for a set of ids: newest first, which is the
// reverse of what the scorer wants.
const newestFirst = (productIds: string[]) =>
  [...productIds].sort(
    (a, b) =>
      (state.products.find((p) => p.id === b)?.createdAt ?? 0) -
      (state.products.find((p) => p.id === a)?.createdAt ?? 0),
  );

beforeEach(() => {
  jest.clearAllMocks();
  reset();
  seedCatalogue();
});

describe("row 370: the shelf keeps the order the scorer produced", () => {
  it("the computed shelf is returned in score order, not the database's order", async () => {
    state.analytics = {
      userId: "user-1",
      actions: tenViewsOfSeed(),
      recommendations: [],
      lastTrained: new Date(0),
    };
    const res = makeRes();
    await getRecommendedProducts({ user: { id: "user-1" } } as any, res, next);

    // The scorer ranks p-best first (20), then p-mid (10), then p-low (0). The
    // read hands them back newest first - exactly backwards.
    expect(newestFirst(["p-best", "p-mid", "p-low"])).toEqual(["p-low", "p-mid", "p-best"]);
    expect(ids(res)).toEqual(["p-best", "p-mid", "p-low"]);
  });

  it("the cached shelf is returned in the order it was stored", async () => {
    state.analytics = {
      userId: "user-1",
      actions: tenViewsOfSeed(),
      recommendations: ["p-best", "p-mid", "p-low"],
      lastTrained: new Date(),
    };
    const res = makeRes();
    await getRecommendedProducts({ user: { id: "user-1" } } as any, res, next);

    expect(ids(res)).toEqual(["p-best", "p-mid", "p-low"]);
  });

  it("drops an id the read did not return instead of leaving a hole", () => {
    const rows = [
      { id: "a", title: "A" },
      { id: "c", title: "C" },
    ];
    expect(inRankedOrder(rows, ["c", "b", "a"]).map((row) => row.id)).toEqual(["c", "a"]);
  });
});

describe("row 371: every empty path falls back to the same shelf", () => {
  // Row 430 changed which non-empty shelf this case gets: a cache whose ids all
  // resolve to nothing is now recomputed instead of answered with the fallback,
  // so this buyer sees their own picks rather than the generic newest-first
  // shelf. What row 371 asked for - that this path is never empty - still holds,
  // and the fallback is still pinned by the case below, where the computation
  // itself has nothing to offer.
  it("cached ids that all went inactive answer with the recomputed shelf, not an empty list", async () => {
    state.products.push({
      id: "p-delisted",
      shopId: "shop-live",
      category: "Pottery",
      ratings: 0,
      status: "Draft",
      createdAt: 900,
    });
    state.analytics = {
      userId: "user-1",
      actions: tenViewsOfSeed(),
      recommendations: ["p-delisted"],
      lastTrained: new Date(),
    };
    const res = makeRes();
    await getRecommendedProducts({ user: { id: "user-1" } } as any, res, next);

    // Recomputed, in score order, and p-delisted is not in it.
    expect(ids(res)).toEqual(["p-best", "p-mid", "p-low"]);
  });

  it("a computation with no candidates answers with the newest products, not an empty list", async () => {
    state.analytics = {
      userId: "user-1",
      actions: [
        ...tenViewsOfSeed(),
        { productId: "p-best", action: "purchase" },
        { productId: "p-mid", action: "purchase" },
        { productId: "p-low", action: "purchase" },
      ],
      recommendations: [],
      lastTrained: new Date(0),
    };
    const res = makeRes();
    await getRecommendedProducts({ user: { id: "user-1" } } as any, res, next);

    // Every active product has been interacted with, so the scorer has nothing
    // to offer. The buyer still gets a shelf.
    expect(ids(res)).not.toEqual([]);
    expect(ids(res)).toEqual(["p-low", "p-mid", "p-best", "p-seed"]);
  });
});

describe("row 373: a missing analytics row does not turn a computed shelf into a 500", () => {
  it("answers 200 with the shelf when the cache write finds the row gone", async () => {
    state.analytics = {
      userId: "user-1",
      actions: tenViewsOfSeed(),
      recommendations: [],
      lastTrained: new Date(0),
    };
    state.analyticsUpdateError = Object.assign(new Error("Record to update not found"), {
      code: "P2025",
    });
    const res = makeRes();
    await getRecommendedProducts({ user: { id: "user-1" } } as any, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(ids(res)).toEqual(["p-best", "p-mid", "p-low"]);
  });

  it("still fails on any other write error, so a broken database stays visible", async () => {
    state.analytics = {
      userId: "user-1",
      actions: tenViewsOfSeed(),
      recommendations: [],
      lastTrained: new Date(0),
    };
    const failure = Object.assign(new Error("Can't reach database server"), { code: "P1001" });
    state.analyticsUpdateError = failure;
    const res = makeRes();
    await getRecommendedProducts({ user: { id: "user-1" } } as any, res, next);

    expect(next).toHaveBeenCalledWith(failure);
    expect(res.json).not.toHaveBeenCalled();
  });
});
