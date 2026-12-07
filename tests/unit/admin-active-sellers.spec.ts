// Row 411. The admin card "Active Sellers" (described as "Verified sellers") was
// prisma.sellers.count() with no predicate, so it counted every seller row that
// ever existed: unverified, blocked, deleted and shop-less ones included. A
// buyer can reach only the sellers the public surfaces show - verified, not
// blocked, not deleted, shop not deleted - and the card now counts exactly that,
// by asking the same function the storefront asks (visibleShopIds).
//
// The fake database below applies the where clauses the code sends to plain
// rows, so the test fails on what the filter does to a row and not on the shape
// it was written in.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    sellers: { findMany: jest.fn(), count: jest.fn() },
    shops: { findMany: jest.fn() },
    users: { count: jest.fn() },
    orders: { count: jest.fn() },
    $runCommandRaw: jest.fn(),
  },
}));
jest.mock("@packages/libs/kafka", () => ({ kafka: {}, kafkaEnabled: false }));

import prisma from "@packages/libs/prisma";
import { fetchSystemStats } from "../../apps/admin-service/src/utils/dashboardData";

const db = prisma as any;

// Just enough of Prisma's where language for the clauses in play: equality,
// { not }, { isSet }, { in }, OR and AND.
const matches = (row: any, where: any = {}): boolean =>
  Object.entries(where).every(([key, cond]: [string, any]) => {
    if (key === "OR") return cond.some((c: any) => matches(row, c));
    if (key === "AND") return cond.every((c: any) => matches(row, c));
    const v = row[key];
    if (cond !== null && typeof cond === "object") {
      if ("not" in cond) return v !== undefined && v !== cond.not;
      if ("isSet" in cond) return (v !== undefined) === cond.isSet;
      if ("in" in cond) return cond.in.includes(v);
    }
    return v === cond;
  });

const live = { isVerified: true, isBlocked: false, isDeleted: false };
const SELLERS = [
  { id: "s-live", ...live },
  { id: "s-unverified", ...live, isVerified: false },
  { id: "s-blocked", ...live, isBlocked: true },
  { id: "s-deleted", ...live, isDeleted: true },
  { id: "s-no-shop", ...live },
  { id: "s-shop-deleted", ...live },
];
const SHOPS = [
  { id: "shop-live", sellerId: "s-live" },
  { id: "shop-unverified", sellerId: "s-unverified" },
  { id: "shop-blocked", sellerId: "s-blocked" },
  { id: "shop-deleted-seller", sellerId: "s-deleted" },
  { id: "shop-gone", sellerId: "s-shop-deleted", isDeleted: true },
];

beforeEach(() => {
  jest.clearAllMocks();
  db.sellers.findMany.mockImplementation(async ({ where }: any) =>
    SELLERS.filter((r) => matches(r, where)),
  );
  db.sellers.count.mockImplementation(async (args: any = {}) =>
    SELLERS.filter((r) => matches(r, args.where)).length,
  );
  db.shops.findMany.mockImplementation(async ({ where }: any) =>
    SHOPS.filter((r) => matches(r, where)),
  );
  db.users.count.mockResolvedValue(0);
  db.orders.count.mockResolvedValue(0);
  db.$runCommandRaw.mockResolvedValue({ ok: 1 });
});

const stats = async () => {
  // The module's database ping races a 3s timer it never clears.
  jest.useFakeTimers();
  try {
    return await fetchSystemStats();
  } finally {
    jest.useRealTimers();
  }
};

describe("admin dashboard, Active Sellers", () => {
  it("counts only the seller a buyer can reach, out of six rows", async () => {
    const result = await stats();
    expect(result.activeSellers).toBe(1);
  });

  it("gains a seller the moment that seller has a live shop", async () => {
    const before = (await stats()).activeSellers;
    SHOPS.push({ id: "shop-extra", sellerId: "s-no-shop" });
    try {
      expect((await stats()).activeSellers).toBe(before + 1);
    } finally {
      SHOPS.pop();
    }
  });
});
