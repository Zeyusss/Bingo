// Row 427. Each device bucket was its own Math.round(x / total * 100), so one
// phone, one tablet and one computer visit printed 33 / 33 / 33 - 99% of the
// visits. The three now come from the largest-remainder split, which always sums
// to 100.
//
// Not changed here: a bucket that is a small share of a large total still rounds
// to 0 (0.4% is 0), and the card prints "0%" for it. That is honest rounding of a
// real fraction, not a sum error; showing "<1%" is a display choice in the UI.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    shops: { findUnique: jest.fn() },
    shopAnalytics: { findUnique: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import { splitPercentages } from "../../packages/utils/percent-split";
import { fetchShopDeviceUsage } from "../../apps/seller-service/src/utils/dashboardData";

const db = prisma as any;

const usage = async (deviceStats: Record<string, number>) => {
  db.shops.findUnique.mockResolvedValue({ id: "shop1" });
  db.shopAnalytics.findUnique.mockResolvedValue({ deviceStats });
  const rows = await fetchShopDeviceUsage("seller1");
  return Object.fromEntries(rows.map((r: any) => [r.id, r.value]));
};

beforeEach(() => jest.clearAllMocks());

describe("seller device usage", () => {
  it("three equal buckets sum to 100, not 99", async () => {
    const v = await usage({ phone: 1, tablet: 1, desktop: 1 });
    expect(v.Phone + v.Tablet + v.Computer).toBe(100);
  });

  it("an uneven split still sums to 100 and keeps its order", async () => {
    const v = await usage({ phone: 5, tablet: 3, desktop: 2 });
    expect(v).toEqual({ Phone: 50, Tablet: 30, Computer: 20 });

    const w = await usage({ phone: 2, tablet: 1, desktop: 1 }); // 50 / 25 / 25
    expect(w.Phone + w.Tablet + w.Computer).toBe(100);
  });

  it("no visits reads 0, 0, 0, not an invented 100", async () => {
    const v = await usage({});
    expect(v).toEqual({ Phone: 0, Tablet: 0, Computer: 0 });
  });
});

describe("splitPercentages", () => {
  it("sums to 100 across awkward counts", () => {
    for (const counts of [[1, 1, 1], [1, 1, 1, 1, 1, 1, 1], [7, 11, 13], [1, 2], [333, 333, 334], [1, 0, 0]]) {
      expect(splitPercentages(counts).reduce((a, b) => a + b, 0)).toBe(100);
    }
  });

  it("moves no share more than one point from its plain rounding", () => {
    const counts = [7, 11, 13, 29];
    const total = counts.reduce((a, b) => a + b, 0);
    splitPercentages(counts).forEach((p, i) => {
      expect(Math.abs(p - (counts[i] / total) * 100)).toBeLessThan(1);
    });
  });

  it("gives ties to the earlier entry", () => {
    expect(splitPercentages([1, 1, 1])).toEqual([34, 33, 33]);
  });

  it("is all zeros for an empty total", () => {
    expect(splitPercentages([0, 0, 0])).toEqual([0, 0, 0]);
  });
});
