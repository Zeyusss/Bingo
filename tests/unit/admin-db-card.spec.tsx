/**
 * @jest-environment jsdom
 */
// The admin dashboard's database card (rows 263 and 264).
//
// The strip used to carry "System Uptime 100% / Last 30 days" and "API Latency
// 250ms / Average response". Both came from one `$runCommandRaw` ping per
// request: the percentage could only be 0 or 100 and nothing recorded a month of
// history, and a failed ping was reported as a fast 0ms under the word
// "average". The two cards are now one, it says what the ping found and how old
// that answer is, and the response keeps the old keys for one release so an
// admin-ui build that has not shipped yet does not read a healthy database as
// down.
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const ping = jest.fn();
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    users: { count: jest.fn(async () => 3) },
    sellers: { findMany: jest.fn(async () => [{ id: "a" }, { id: "b" }]) },
    shops: { findMany: jest.fn(async () => [{ id: "x" }, { id: "y" }]) },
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
import {
  MetricsOverview,
  databaseCheckedLabel,
  databaseValue,
} from "../../apps/admin-ui/src/app/dashboard/components/MetricsOverview";

const render = () => renderToStaticMarkup(React.createElement(MetricsOverview));

afterEach(() => jest.clearAllMocks());

describe("the server's answer", () => {
  it("sends what the ping found, when it was taken, and the old keys", async () => {
    ping.mockResolvedValue({ ok: 1 });

    const result: any = await fetchSystemStats();

    expect(result.databaseReachable).toBe(true);
    expect(typeof result.databaseLatencyMs).toBe("number");
    expect(Number.isNaN(Date.parse(result.checkedAt))).toBe(false);
    // Deprecated for one release: a stale admin-ui build reads these.
    expect(result).toHaveProperty("uptime", 100);
    expect(result).toHaveProperty("apiLatency", result.databaseLatencyMs);
  });

  it("sends null, not 0, when the ping did not answer", async () => {
    ping.mockRejectedValue(new Error("no answer"));

    const result: any = await fetchSystemStats();

    expect(result.databaseReachable).toBe(false);
    expect(result.databaseLatencyMs).toBeNull();
    // The old keys still say 0 so an undeployed build does not read a dead
    // database as healthy. Pinned separately: forcing uptime to 100 here is the
    // inverse of the hazard this PR closes.
    expect(result).toHaveProperty("apiLatency", 0);
    expect(result).toHaveProperty("uptime", 0);
  });
});

describe("the card's value", () => {
  it("says up with the round trip, not a percentage", () => {
    expect(databaseValue({ databaseReachable: true, databaseLatencyMs: 42 })).toBe(
      "Up, 42ms"
    );
  });

  it("says not answering when the ping failed or timed out", () => {
    expect(databaseValue({ databaseReachable: false, databaseLatencyMs: null })).toBe(
      "Not answering"
    );
    // A reachable flag with no measurement is still no measurement.
    expect(databaseValue({ databaseReachable: true, databaseLatencyMs: null })).toBe(
      "Not answering"
    );
  });

  it("says unknown when the server did not report", () => {
    expect(databaseValue(undefined)).toBe("Unknown");
    expect(databaseValue({})).toBe("Unknown");
  });
});

describe("the card's check-time line", () => {
  const at = "2026-12-06T11:00:00.000Z";
  const shown = (iso: string) =>
    new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" }).format(
      new Date(iso)
    );

  it("shows the time the ping was taken, which cannot go stale", () => {
    // Absolute rather than "12s ago": nothing re-renders between the two-minute
    // refetches, so a relative age could read "just now" over an hour-old answer.
    expect(databaseCheckedLabel(at)).toBe(`Checked ${shown(at)}`);
  });

  it("says so when there is no check time", () => {
    expect(databaseCheckedLabel(undefined)).toBe("Check time not reported");
    expect(databaseCheckedLabel("not a date")).toBe("Check time not reported");
  });
});

describe("the strip", () => {
  it("has one database card and four columns", () => {
    mockStats.current = {
      totalUsers: 5555,
      activeSellers: 111,
      ordersToday: 313,
      databaseReachable: true,
      databaseLatencyMs: 42,
      checkedAt: new Date().toISOString(),
    };

    const html = render();

    expect(html).toContain(">Up, 42ms<");
    expect(html).toMatch(/Checked \d{1,2}:\d{2}/);
    expect(html).toContain("lg:grid-cols-4");
    // The second database card is gone, and with it the words that claimed a
    // month of monitoring or an average.
    expect(html).not.toContain("Database Latency");
    expect(html).not.toContain("Last 30 days");
    expect(html).not.toContain("Average response");
    expect(html.match(/>Database</g) || []).toHaveLength(1);
  });

  it("says not answering in the card when the ping failed", () => {
    mockStats.current = {
      totalUsers: 5555,
      activeSellers: 111,
      ordersToday: 313,
      databaseReachable: false,
      databaseLatencyMs: null,
      checkedAt: new Date().toISOString(),
    };

    const html = render();

    expect(html).toContain(">Not answering<");
    expect(html).not.toContain("0ms");
    expect(html).not.toContain(">0%<");
  });
});
