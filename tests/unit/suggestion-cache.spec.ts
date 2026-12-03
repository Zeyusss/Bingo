// The search suggestion cache stays bounded and drops expired entries first.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));
import { cacheSuggestion } from "../../apps/product-service/src/controllers/product/search";

it("never grows past the maximum", () => {
  const cache = new Map<string, { data: any; timestamp: number }>();
  for (let i = 0; i < 50; i++) cacheSuggestion(cache, `k${i}`, i, 1000 + i, 10, 300000);
  expect(cache.size).toBe(10);
  expect(cache.has("k49")).toBe(true);
  expect(cache.has("k0")).toBe(false);
});
it("removes expired entries before live ones", () => {
  const cache = new Map<string, { data: any; timestamp: number }>();
  cacheSuggestion(cache, "old", 1, 0, 2, 100);
  cacheSuggestion(cache, "live", 2, 150, 2, 100);
  cacheSuggestion(cache, "new", 3, 200, 2, 100);
  expect([...cache.keys()].sort()).toEqual(["live", "new"]);
});
it("updating an existing key does not evict", () => {
  const cache = new Map<string, { data: any; timestamp: number }>();
  cacheSuggestion(cache, "a", 1, 0, 2, 100);
  cacheSuggestion(cache, "b", 2, 0, 2, 100);
  cacheSuggestion(cache, "a", 3, 10, 2, 100);
  expect(cache.size).toBe(2);
  expect(cache.get("a")!.data).toBe(3);
});
