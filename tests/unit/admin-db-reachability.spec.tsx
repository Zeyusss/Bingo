/**
 * @jest-environment jsdom
 */
// The admin dashboard's "System Uptime" card.
//
// The server answered `uptime: dbLatency === null ? 0 : 100` from a single ping
// (apps/admin-service/src/utils/dashboardData.ts:180): a percentage that can
// only ever be 0 or 100, with no history behind it, printed under the label
// "Last 30 days". It now reports whether the database answered this request's
// ping, and the card says that instead.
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
  it("reports reachability, not a percentage", async () => {
    ping.mockResolvedValue({ ok: 1 });

    const result: any = await fetchSystemStats();

    expect(result.databaseReachable).toBe(true);
    // A field that can only be 0 or 100 is not an uptime.
    expect(result).not.toHaveProperty("uptime");
  });

  it("says the database did not answer when the ping fails", async () => {
    ping.mockRejectedValue(new Error("no answer"));

    const result: any = await fetchSystemStats();

    expect(result.databaseReachable).toBe(false);
  });
});

describe("the card", () => {
  it("says unreachable, not 0%, when the ping did not answer", () => {
    mockStats.current = {
      totalUsers: 1,
      activeSellers: 1,
      ordersToday: 1,
      databaseReachable: false,
      apiLatency: 0,
    };

    const html = render();

    expect(html).toContain(">Unreachable<");
    expect(html).not.toContain(">0%<");
    // "Last 30 days" claimed a window nothing measured.
    expect(html).not.toContain("Last 30 days");
  });

  it("says reachable when it answered", () => {
    mockStats.current = {
      totalUsers: 1,
      activeSellers: 1,
      ordersToday: 1,
      databaseReachable: true,
      apiLatency: 42,
    };

    const html = render();

    expect(html).toContain(">Reachable<");
    expect(html).not.toContain(">100%<");
  });
});
