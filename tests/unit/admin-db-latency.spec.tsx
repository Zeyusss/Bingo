/**
 * @jest-environment jsdom
 */
// The admin dashboard's "API Latency" card.
//
// The server sent `apiLatency: dbLatency ?? 0` from one ping
// (apps/admin-service/src/utils/dashboardData.ts:181), so a database that never
// answered was reported as a fast 0ms, and the card called one round trip an
// "Average response". The field is now `databaseLatencyMs` and keeps the null,
// and the card says Unknown instead of inventing a number.
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const ping = jest.fn();
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    users: { count: jest.fn(async () => 3) },
    sellers: { count: jest.fn(async () => 2) },
    orders: { count: jest.fn(async () => 1) },
    $runCommandRaw: (...args: unknown[]) => ping(...args),
  },
}));

jest.mock("@packages/libs/kafka", () => ({
  __esModule: true,
  kafkaEnabled: false,
  kafka: {},
}));

const mockStats: { current: any } = { current: {} };
jest.mock("apps/admin-ui/src/hooks/useDashboardData", () => ({
  __esModule: true,
  useSystemStats: () => ({
    data: mockStats.current,
    isLoading: false,
    error: null,
    refetch: () => undefined,
  }),
}));

import { fetchSystemStats } from "../../apps/admin-service/src/utils/dashboardData";
import { MetricsOverview } from "../../apps/admin-ui/src/app/dashboard/components/MetricsOverview";

const render = () => renderToStaticMarkup(React.createElement(MetricsOverview));

afterEach(() => jest.clearAllMocks());

describe("the server's answer", () => {
  it("sends the round trip it measured", async () => {
    ping.mockResolvedValue({ ok: 1 });

    const result: any = await fetchSystemStats();

    expect(typeof result.databaseLatencyMs).toBe("number");
    expect(result.databaseLatencyMs).toBeGreaterThanOrEqual(0);
    expect(result).not.toHaveProperty("apiLatency");
  });

  it("sends null, not 0, when the ping did not answer", async () => {
    ping.mockRejectedValue(new Error("no answer"));

    const result: any = await fetchSystemStats();

    // 0ms is a real measurement. A failure is not one.
    expect(result.databaseLatencyMs).toBeNull();
  });
});

describe("the card", () => {
  it("says unknown rather than 0ms when the ping did not answer", () => {
    mockStats.current = {
      totalUsers: 1,
      activeSellers: 1,
      ordersToday: 1,
      databaseReachable: false,
      databaseLatencyMs: null,
    };

    const html = render();

    expect(html).toContain(">Unknown<");
    expect(html).not.toContain(">0ms<");
    // One round trip was never an average.
    expect(html).not.toContain("Average response");
  });

  it("prints the round trip it was given", () => {
    mockStats.current = {
      totalUsers: 1,
      activeSellers: 1,
      ordersToday: 1,
      databaseReachable: true,
      databaseLatencyMs: 42,
    };

    const html = render();

    expect(html).toContain(">42ms<");
  });
});
