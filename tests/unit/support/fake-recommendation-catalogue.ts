// A Prisma stand-in for the recommendation service.
//
// The service's whole job is deciding which rows come back, so a fake that
// returns a prepared list would only test itself. This one evaluates the `where`
// the controller actually emits against a seeded catalogue, including the
// two-arm isDeleted clause `withProductNotDeleted` builds and the shop filter
// `visibleShopIds` produces.
//
// It supports exactly the keys these queries use and throws on anything else, so
// a query that grows a condition the fake does not understand fails loudly here
// instead of passing quietly.

export type FakeSeller = {
  id: string;
  isVerified: boolean;
  isBlocked: boolean;
  isDeleted?: boolean;
};

export type FakeShop = {
  id: string;
  sellerId: string;
  name: string;
  isDeleted?: boolean;
};

export type FakeProduct = {
  id: string;
  shopId: string;
  category: string;
  ratings: number;
  status: string;
  isDeleted?: boolean;
  createdAt: number;
};

export const state = {
  sellers: [] as FakeSeller[],
  shops: [] as FakeShop[],
  products: [] as FakeProduct[],
  analytics: null as null | {
    userId: string;
    actions?: any[];
    recommendations?: string[];
    lastTrained?: Date;
  },
  // The args of every products.findMany, in call order.
  productQueries: [] as any[],
  // The args of every userAnalytics.update, in call order.
  analyticsWrites: [] as any[],
  // Answer the next cache write with this error instead of applying it, so a
  // race the handler cannot otherwise be put in can be reproduced.
  analyticsUpdateError: null as null | Error,
};

export const reset = () => {
  state.sellers = [];
  state.shops = [];
  state.products = [];
  state.analytics = null;
  state.productQueries = [];
  state.analyticsWrites = [];
  state.analyticsUpdateError = null;
};

const unsupported = (what: string): never => {
  throw new Error(`fake catalogue: unsupported ${what}`);
};

const inList = (value: any, expected: any, column: string): boolean => {
  if (expected && typeof expected === "object" && Array.isArray(expected.in)) {
    return (expected.in as any[]).includes(value);
  }
  return unsupported(`${column} filter ${JSON.stringify(expected)}`);
};

// products.isDeleted and shops.isDeleted are optional: `{ not: true }` keeps a
// plain false and an absent field, `{ isSet: false }` keeps only the absent one.
const matchesOptionalDeleted = (value: boolean | undefined, expected: any): boolean => {
  if (expected === true || expected === false) return value === expected;
  if (expected && typeof expected === "object") {
    if (expected.not === true) return value !== true;
    if (expected.isSet === false) return value === undefined;
  }
  return unsupported(`isDeleted filter ${JSON.stringify(expected)}`);
};

const matchesProduct = (row: FakeProduct, where: any): boolean => {
  for (const [key, expected] of Object.entries(where ?? {})) {
    if (key === "AND") {
      const arms = Array.isArray(expected) ? expected : [expected];
      if (!arms.every((arm) => matchesProduct(row, arm))) return false;
      continue;
    }
    if (key === "OR") {
      const arms = Array.isArray(expected) ? expected : [expected];
      if (!arms.some((arm) => matchesProduct(row, arm))) return false;
      continue;
    }
    if (key === "status") {
      if (row.status !== expected) return false;
      continue;
    }
    if (key === "id") {
      if (!inList(row.id, expected, "id")) return false;
      continue;
    }
    if (key === "shopId") {
      if (!inList(row.shopId, expected, "shopId")) return false;
      continue;
    }
    if (key === "isDeleted") {
      if (!matchesOptionalDeleted(row.isDeleted, expected)) return false;
      continue;
    }
    return unsupported(`products where key ${key}`);
  }
  return true;
};

const matchesSeller = (row: FakeSeller, where: any): boolean => {
  for (const [key, expected] of Object.entries(where ?? {})) {
    if (key === "isVerified" || key === "isBlocked") {
      if (row[key as "isVerified" | "isBlocked"] !== expected) return false;
      continue;
    }
    if (key === "isDeleted") {
      if (!matchesOptionalDeleted(row.isDeleted, expected)) return false;
      continue;
    }
    return unsupported(`sellers where key ${key}`);
  }
  return true;
};

const matchesShop = (row: FakeShop, where: any): boolean => {
  for (const [key, expected] of Object.entries(where ?? {})) {
    if (key === "sellerId") {
      if (!inList(row.sellerId, expected, "sellerId")) return false;
      continue;
    }
    if (key === "isDeleted") {
      if (!matchesOptionalDeleted(row.isDeleted, expected)) return false;
      continue;
    }
    if (key === "OR") {
      const arms = Array.isArray(expected) ? expected : [expected];
      if (!arms.some((arm) => matchesShop(row, arm))) return false;
      continue;
    }
    return unsupported(`shops where key ${key}`);
  }
  return true;
};

const withRelations = (row: FakeProduct) => ({
  ...row,
  images: [],
  Shop: state.shops.find((shop) => shop.id === row.shopId) ?? null,
});

const byNewestFirst = (a: FakeProduct, b: FakeProduct) => b.createdAt - a.createdAt;

export const prismaFake = () => ({
  products: {
    findMany: async (args: any = {}) => {
      state.productQueries.push(args);
      let rows = state.products.filter((row) => matchesProduct(row, args.where));

      // The collection is scanned by its createdAt index, so it hands rows back
      // newest first. A query that does not ask for an order gets that order -
      // which is the point: an unordered read is not the order the caller passed
      // in, and a test that assumed otherwise would pass without the fix.
      rows = [...rows].sort(byNewestFirst);
      if (args.orderBy && args.orderBy.createdAt !== "desc") {
        unsupported(`products orderBy ${JSON.stringify(args.orderBy)}`);
      }

      if (typeof args.take === "number") rows = rows.slice(0, args.take);

      if (args.select) {
        return rows.map((row) =>
          Object.fromEntries(Object.keys(args.select).map((key) => [key, (row as any)[key]])),
        );
      }
      return rows.map(withRelations);
    },
  },
  sellers: {
    findMany: async (args: any = {}) =>
      state.sellers.filter((row) => matchesSeller(row, args.where)).map((row) => ({ id: row.id })),
  },
  shops: {
    findMany: async (args: any = {}) =>
      state.shops.filter((row) => matchesShop(row, args.where)).map((row) => ({ id: row.id })),
  },
  userAnalytics: {
    findUnique: async (args: any = {}) => {
      if (!state.analytics) return null;
      if (args.where?.userId !== state.analytics.userId) return null;
      return state.analytics;
    },
    update: async (args: any = {}) => {
      state.analyticsWrites.push(args);
      if (state.analyticsUpdateError) throw state.analyticsUpdateError;
      if (!state.analytics || args.where?.userId !== state.analytics.userId) {
        throw Object.assign(new Error("Record to update not found"), { code: "P2025" });
      }
      state.analytics = { ...state.analytics, ...args.data };
      return state.analytics;
    },
  },
});
