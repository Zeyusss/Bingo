// Row 320. The seller dashboard's "Active Listings" counted products that had
// stock and were not deleted, and ignored status - so Draft and Pending products
// counted as active listings while the storefront lists only `status: "Active"`.
// A seller read twelve and buyers saw eight, and a draft the seller believed was
// live was invisible.
//
// The reviewer's follow-up on the same row: the storefront filters the shop
// before it filters the products (visibleShopIds in product-service), so a shop
// buyers cannot reach has no live listings however full its catalogue is. The
// count now follows the shop too, and the reason travels back with it so the
// card can say why it reads zero.
//
// The fake below honours the `where` it is given, so the assertion is about the
// query the dashboard builds rather than about a list handed to it.
jest.mock("@packages/libs/prisma", () => {
  const products: any[] = [];
  const state: { shop: any } = {
    shop: {
      id: "shop-1",
      isDeleted: false,
      sellers: { isVerified: true, isBlocked: false, isDeleted: false },
    },
  };

  // Just enough of a Prisma where to be honest about this query: equality, the
  // operators the shared not-deleted clause compiles to ({ not: true }, { isSet }),
  // a numeric gt, and AND / OR / NOT.
  const fieldMatches = (actual: any, expected: any): boolean => {
    if (expected && typeof expected === "object" && !Array.isArray(expected)) {
      if ("not" in expected) return actual !== expected.not;
      if ("isSet" in expected) return expected.isSet ? actual !== undefined : actual === undefined;
      if ("gt" in expected) return Number(actual) > Number(expected.gt);
      throw new Error(`fake where: unsupported operator ${JSON.stringify(expected)}`);
    }
    return actual === expected;
  };

  const matches = (row: any, where: any): boolean => {
    if (!where) return true;
    return Object.entries(where).every(([key, value]: [string, any]) => {
      if (key === "AND") return (Array.isArray(value) ? value : [value]).every((w: any) => matches(row, w));
      if (key === "OR") return (Array.isArray(value) ? value : [value]).some((w: any) => matches(row, w));
      if (key === "NOT") return !matches(row, value);
      return fieldMatches(row[key], value);
    });
  };

  return {
    __esModule: true,
    default: {
      __products: products,
      get __shop() {
        return state.shop;
      },
      set __shop(next: any) {
        state.shop = next;
      },
      // Both reads - the shop for the counts and the one for its rating - get the
      // same row, which is what findUnique returns for the same shop.
      shops: { findUnique: async () => state.shop },
      products: { count: async ({ where }: any) => products.filter((row) => matches(row, where)).length },
      orders: { count: async () => 0, findMany: async () => [], aggregateRaw: async () => [] },
      shopAnalytics: { findUnique: async () => null },
    },
  };
});

import { liveVerifiedSellerIs } from "@packages/libs/mongo/unset";
import prisma from "@packages/libs/prisma";
import {
  fetchShopStats,
  shopHiddenReasonOf,
} from "../../apps/seller-service/src/utils/dashboardData";

const fake = prisma as any;

const product = (id: string, status: string, stock: number, isDeleted = false) => ({
  id,
  shopId: "shop-1",
  status,
  stock,
  isDeleted,
});

const visibleShop = () => ({
  id: "shop-1",
  isDeleted: false,
  sellers: { isVerified: true, isBlocked: false, isDeleted: false },
});

beforeEach(() => {
  fake.__products.length = 0;
  fake.__shop = visibleShop();
});

it("counts only the products a buyer can see", async () => {
  // The row's case: two Active and one Draft, all with stock.
  fake.__products.push(
    product("p-1", "Active", 5),
    product("p-2", "Active", 1),
    product("p-3", "Draft", 9),
  );

  const stats = await fetchShopStats("seller-1");

  expect(stats.activeListings).toBe(2);
  // The total is untouched: it counts everything in the shop, which is what a
  // seller needs to see beside the live figure.
  expect(stats.totalProducts).toBe(3);
});

it("does not count a Pending product, which buyers cannot see either", async () => {
  fake.__products.push(product("p-1", "Active", 2), product("p-2", "Pending", 7));

  const stats = await fetchShopStats("seller-1");

  expect(stats.activeListings).toBe(1);
});

it("still counts an Active product that has sold out", async () => {
  // The storefront filters status, not stock, so a sold-out Active product is
  // still on it. Dropping the stock clause is deliberate, not an oversight.
  fake.__products.push(product("p-1", "Active", 0));

  const stats = await fetchShopStats("seller-1");

  expect(stats.activeListings).toBe(1);
});

it("does not count a deleted Active product", async () => {
  fake.__products.push(product("p-1", "Active", 3), product("p-2", "Active", 3, true));

  const stats = await fetchShopStats("seller-1");

  expect(stats.activeListings).toBe(1);
});

it("counts no live listings when the shop itself is not on the storefront", async () => {
  fake.__products.push(
    product("p-1", "Active", 4),
    product("p-2", "Active", 2),
    product("p-3", "Active", 7),
  );
  fake.__shop = {
    id: "shop-1",
    isDeleted: false,
    sellers: { isVerified: true, isBlocked: true, isDeleted: false },
  };

  const stats = await fetchShopStats("seller-1");

  expect(stats.activeListings).toBe(0);
  // The catalogue figures stay: they are the seller's own rows, and a seller
  // whose shop is blocked still needs to see what is in it.
  expect(stats.totalProducts).toBe(3);
  // And the reason comes back, so the card can say why the count is zero.
  expect(stats.shopHiddenReason).toBe("blocked");
});

it("names an unverified seller's shop rather than reporting its listings live", async () => {
  fake.__products.push(product("p-1", "Active", 1));
  fake.__shop = {
    id: "shop-1",
    isDeleted: false,
    sellers: { isVerified: false, isBlocked: false, isDeleted: false },
  };

  const stats = await fetchShopStats("seller-1");

  expect(stats.activeListings).toBe(0);
  expect(stats.shopHiddenReason).toBe("unverified");
});

it("leaves the reason empty for a shop buyers can see", async () => {
  fake.__products.push(product("p-1", "Active", 1));

  const stats = await fetchShopStats("seller-1");

  expect(stats.activeListings).toBe(1);
  expect(stats.shopHiddenReason).toBeNull();
});

// The reason is written out by hand in the dashboard, so it has to agree with the
// storefront's shared clause on every combination - otherwise a shop could be
// hidden with no reason to show, or shown while carrying a reason that is not
// true. The seller's three columns are required booleans, so absent values are
// not a case the helper has to answer for.
it("agrees with the storefront's visibility clause on every combination", () => {
  const storefrontShows = (seller: Record<string, any>, shopDeleted: boolean) => {
    if (shopDeleted === true) return false;
    return Object.entries(liveVerifiedSellerIs).every(([field, expected]: [string, any]) => {
      if (expected && typeof expected === "object" && "not" in expected) {
        return seller[field] !== expected.not;
      }
      return seller[field] === expected;
    });
  };

  for (const isVerified of [true, false]) {
    for (const isBlocked of [true, false]) {
      for (const isDeleted of [true, false]) {
        for (const shopDeleted of [true, false]) {
          const shop = {
            isDeleted: shopDeleted,
            sellers: { isVerified, isBlocked, isDeleted },
          };
          expect({
            shop,
            reason: shopHiddenReasonOf(shop),
            shown: storefrontShows(shop.sellers, shopDeleted),
          }).toEqual({
            shop,
            reason: storefrontShows(shop.sellers, shopDeleted) ? null : expect.any(String),
            shown: storefrontShows(shop.sellers, shopDeleted),
          });
        }
      }
    }
  }
});
