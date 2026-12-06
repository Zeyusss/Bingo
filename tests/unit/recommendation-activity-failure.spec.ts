// Row 429: a failed activity read was answered as an empty shelf, and published
// as a success.
//
// `getUserActivity` caught every error and returned `[]`, so the one read that
// makes a recommendation personal was indistinguishable from a buyer with no
// activity. The handler then wrote an empty recommendation list to the cache,
// stamped `lastTrained`, and answered 200 - and after the fallback landed (371)
// it answered 200 with a generic shelf, which is worse: the buyer is shown
// something plausible and nothing says the read failed.
//
// This spec injects the failing read directly, because that is what has to be
// reproduced - the point is what the handler does with it, not which query it
// sends. The two cases together are the whole row: a failure and an empty are
// different facts and now answer differently.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    userAnalytics: { findUnique: jest.fn(), update: jest.fn() },
    products: { findMany: jest.fn() },
    sellers: { findMany: jest.fn() },
    shops: { findMany: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import { getRecommendedProducts } from "../../apps/recommendation-service/src/controllers/recommendation";

const db = prisma as any;
const next = jest.fn();
const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const fallbackProduct = {
  id: "p-newest",
  shopId: "shop-live",
  category: "Pottery",
  ratings: 0,
  status: "Active",
  createdAt: 10,
  images: [],
  Shop: { id: "shop-live", name: "Live shop" },
};

// Twelve raw actions, so the handler takes the scoring branch rather than the
// low-activity fallback.
const twelveActions = () =>
  Array.from({ length: 12 }, () => ({ productId: "p-seed", action: "product_view" }));

beforeEach(() => {
  jest.clearAllMocks();
  db.sellers.findMany.mockResolvedValue([{ id: "seller-live" }]);
  db.shops.findMany.mockResolvedValue([{ id: "shop-live" }]);
  db.products.findMany.mockResolvedValue([fallbackProduct]);
  db.userAnalytics.update.mockResolvedValue({});
  // The handler's own read, then the activity read inside the scorer.
  db.userAnalytics.findUnique.mockResolvedValue({
    userId: "user-1",
    actions: twelveActions(),
    recommendations: [],
    lastTrained: new Date(0),
  });
});

describe("row 429: a failed activity read is a failure, not an empty shelf", () => {
  it("answers with the error instead of 200, and writes no cache", async () => {
    const failure = Object.assign(new Error("Timed out fetching a new connection"), {
      code: "P2024",
    });
    db.userAnalytics.findUnique
      .mockResolvedValueOnce({
        userId: "user-1",
        actions: twelveActions(),
        recommendations: [],
        lastTrained: new Date(0),
      })
      .mockRejectedValueOnce(failure);

    const res = makeRes();
    await getRecommendedProducts({ user: { id: "user-1" } } as any, res, next);

    expect(next).toHaveBeenCalledWith(failure);
    expect(res.json).not.toHaveBeenCalled();
    expect(db.userAnalytics.update).not.toHaveBeenCalled();
  });

  it("still answers 200 when the activity is genuinely unusable, so the two are not the same fact", async () => {
    db.userAnalytics.findUnique.mockResolvedValue({
      userId: "user-1",
      // Twelve actions, none of a type the scorer knows: an empty shelf from a
      // read that worked.
      actions: Array.from({ length: 12 }, () => ({ productId: "p-seed", action: "shop_visit" })),
      recommendations: [],
      lastTrained: new Date(0),
    });

    const res = makeRes();
    await getRecommendedProducts({ user: { id: "user-1" } } as any, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json.mock.calls[0][0].recommendations).toHaveLength(1);
  });
});
