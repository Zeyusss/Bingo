jest.mock("../../apps/recommendation-service/src/services/fetch-user-activity", () => ({
  getUserActivity: jest.fn(),
}));

import { getUserActivity } from "../../apps/recommendation-service/src/services/fetch-user-activity";
import { recommendProducts } from "../../apps/recommendation-service/src/services/recommendationService";

const mockedActivity = getUserActivity as jest.Mock;

const products = [
  { id: "p1", shopId: "s1", category: "Pottery", ratings: 0, status: "Active" },
  { id: "p2", shopId: "s2", category: "Pottery", ratings: 0, status: "Active" },
  { id: "p3", shopId: "s3", category: "Jewelry", ratings: 0, status: "Active" },
];

describe("recommendProducts", () => {
  it("reads the action type the analytics service stores and scores by category", async () => {
    mockedActivity.mockResolvedValue([
      { productId: "p1", shopId: "s1", action: "purchase" },
    ]);
    const result = await recommendProducts("user-1", products);
    expect(result).toEqual(["p2", "p3"]);
  });

  it("still understands the older actionType key", async () => {
    mockedActivity.mockResolvedValue([{ productId: "p1", actionType: "add_to_cart" }]);
    const result = await recommendProducts("user-1", products);
    expect(result[0]).toBe("p2");
  });

  it("never recommends products that are not Active", async () => {
    mockedActivity.mockResolvedValue([
      { productId: "p1", action: "purchase" },
    ]);
    const withDrafts = [
      ...products,
      { id: "p4", shopId: "s2", category: "Pottery", ratings: 5, status: "Draft" },
      { id: "p5", shopId: "s2", category: "Pottery", ratings: 5, status: "Pending" },
    ];
    const result = await recommendProducts("user-1", withDrafts);
    expect(result).not.toContain("p4");
    expect(result).not.toContain("p5");
    expect(result).toContain("p2");
  });

  it("returns nothing when the user has no usable actions", async () => {
    mockedActivity.mockResolvedValue([{ productId: "p1", action: "shop_visit" }]);
    expect(await recommendProducts("user-1", products)).toEqual([]);
  });
});
