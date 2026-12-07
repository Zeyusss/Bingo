// Row 690. The admin device-usage card is the seller-side defect of 427 one
// service over: each bucket was its own Math.round(x / total * 100), so one
// phone, one tablet and one computer visit printed 33 / 33 / 33 - 99% of the
// visits. The three now come from the same largest-remainder split 427 uses.
//
// Not changed here: a bucket that is a small share of a large total still rounds
// to 0 (0.4% is 0), and the card prints "0%" for it. That is honest rounding of a
// real fraction, not a sum error; showing "<1%" is a display choice in the UI.
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    userAnalytics: { findMany: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import { fetchDeviceUsage } from "../../apps/admin-service/src/utils/dashboardData";

const db = prisma as any;

const usage = async (devices: string[]) => {
  db.userAnalytics.findMany.mockResolvedValue(devices.map((device) => ({ device })));
  const rows = await fetchDeviceUsage();
  return Object.fromEntries(rows.map((r: any) => [r.id, r.value]));
};

beforeEach(() => jest.clearAllMocks());

describe("admin device usage", () => {
  it("three equal buckets sum to 100, not 99", async () => {
    const v = await usage(["phone", "tablet", "desktop"]);
    expect(v.Phone + v.Tablet + v.Computer).toBe(100);
  });

  it("an uneven split still sums to 100 and keeps its order", async () => {
    const v = await usage([
      "phone",
      "phone",
      "phone",
      "phone",
      "phone",
      "tablet",
      "tablet",
      "tablet",
      "desktop",
      "desktop",
    ]); // 50 / 30 / 20
    expect(v).toEqual({ Phone: 50, Tablet: 30, Computer: 20 });

    const w = await usage(["phone", "phone", "tablet", "desktop"]); // 50 / 25 / 25
    expect(w.Phone + w.Tablet + w.Computer).toBe(100);
  });

  it("still classifies the same device strings into the same buckets", async () => {
    const v = await usage([
      "android phone",
      "android phone",
      "tablet",
      "linux desktop",
      "MacBook Pro",
    ]); // the MacBook matches no bucket and is ignored, as before
    expect(v).toEqual({ Phone: 50, Tablet: 25, Computer: 25 });
  });

  it("no visits reads 0, 0, 0, not an invented 100", async () => {
    const v = await usage([]);
    expect(v).toEqual({ Phone: 0, Tablet: 0, Computer: 0 });
  });
});
