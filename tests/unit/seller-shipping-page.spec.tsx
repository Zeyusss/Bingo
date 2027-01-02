/**
 * @jest-environment jsdom
 */
// The shop's delivery screen: the switch, the zones, and the sentence that keeps a seller from
// thinking their own rates leave part of the country unpriced.
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";

jest.mock("@packages/libs/auth/csrf-client", () => ({
  __esModule: true,
  withCsrfRetry: (run: any) => run({}),
}));

const getMock = jest.fn();
const requestMock = jest.fn();
jest.mock("axios", () => ({
  __esModule: true,
  default: {
    get: (...a: any[]) => getMock(...a),
    request: (...a: any[]) => requestMock(...a),
  },
}));

import { readFileSync } from "node:fs";
import { join } from "node:path";

import ShippingSettingsPage from "../../apps/seller-ui/src/app/(routes)/dashboard/settings/shipping/page";

// Read as text rather than through a helper that builds the path, so the map that tracks which specs
// read which files (tests/spec-text-reads.json) can resolve every one of them.
const SELLER_NEXT_CONFIG = readFileSync(join(__dirname, "../..", "apps/seller-ui/next.config.js"), "utf8");
const SHIPPING_PAGE = readFileSync(
  join(__dirname, "../..", "apps/seller-ui/src/app/(routes)/dashboard/settings/shipping/page.tsx"),
  "utf8",
);
const DASHBOARD_SETTINGS_PAGE = readFileSync(
  join(__dirname, "../..", "apps/seller-ui/src/app/(routes)/dashboard/settings/page.tsx"),
  "utf8",
);
const SIDEBAR = readFileSync(
  join(__dirname, "../..", "apps/seller-ui/src/shared/components/sidebar/sidebar.tsx"),
  "utf8",
);

const governorate = (id: number, name: string) => ({ id, name, nameAr: name });

const payload = (over: Record<string, unknown> = {}) => ({
  mode: "platform",
  zones: [],
  governorates: [governorate(1, "Cairo"), governorate(2, "Giza"), governorate(3, "Aswan")],
  pricedZoneCount: 0,
  ...over,
});

const zone = (over: Record<string, unknown> = {}) => ({
  key: "shop-1-cairo",
  name: "Cairo",
  governorateIds: [1],
  position: 0,
  isFallback: false,
  priced: true,
  rate: { name: "Standard delivery", rateType: "flat", rateValue: 4500, perItemMinor: null, freeAboveMinor: null },
  ...over,
});

const renderPage = async (body: Record<string, unknown>) => {
  getMock.mockResolvedValue({ data: body });
  render(<ShippingSettingsPage />);
  await waitFor(() => expect(getMock).toHaveBeenCalled());
  await waitFor(() => expect(screen.queryByText(/Reading your delivery rates/)).toBeNull());
};

beforeEach(() => {
  jest.clearAllMocks();
  requestMock.mockResolvedValue({ data: { success: true } });
});

afterEach(() => cleanup());


describe("the way in, and the prefix it talks to", () => {
  // The defect these two pin was invisible to every case above, because they mock the transport: the
  // page asked `/api/shipping`, the gateway mounts /api to auth-service, and a live seller got one
  // red banner and an empty screen. A mocked axios answers whatever it is told to answer.
  it("calls a prefix the seller-ui actually proxies, so the gateway can route it", () => {
    const proxied = [...SELLER_NEXT_CONFIG.matchAll(/source:\s*"([^"]*)"/g)].map((match) => match[1]);
    const called = [...new Set([...SHIPPING_PAGE.matchAll(/\/([a-z-]+)\/api\//g)].map((match) => match[1]))];

    expect(called.length).toBeGreaterThan(0);
    for (const segment of called) {
      expect(proxied.some((source) => source.startsWith(`/${segment}/api/`))).toBe(true);
    }
    // The seller service is not on /api, which is the whole of the bug: auth-service owns that path.
    expect(called).toContain("seller");
    expect(called).not.toContain("api");
  });

  it("is reachable from the page the sidebar's Settings item opens", () => {
    const reached = /href="(\/dashboard\/settings)"/.exec(SIDEBAR)?.[1];
    expect(reached).toBe("/dashboard/settings");
    // A card on /settings was a feature nobody following the sidebar could arrive at.
    expect(DASHBOARD_SETTINGS_PAGE).toContain('href="/dashboard/settings/shipping"');
  });
});

describe("the shop's delivery screen", () => {
  it("starts on Bingo's rates and says what that means", async () => {
    await renderPage(payload());

    expect(screen.getByText(/Bingo's rates price every address for this shop/)).toBeTruthy();
    // No zone list until the shop prices its own: there is nothing to show on the platform's table.
    expect(screen.queryByRole("button", { name: "Add a zone" })).toBeNull();
  });

  it("switches the shop to its own rates", async () => {
    await renderPage(payload());

    fireEvent.click(screen.getByRole("button", { name: "Use my own rates" }));

    await waitFor(() =>
      expect(requestMock).toHaveBeenCalledWith(
        expect.objectContaining({ method: "patch", url: expect.stringContaining("/api/shipping/mode"), data: { mode: "own" } }),
      ),
    );
  });

  it("says nothing is priced yet when the shop is on its own rates with no zones", async () => {
    // The state a seller lands in the moment they switch: the platform's prices still apply, so
    // nothing is broken - and the screen says that rather than showing an empty list.
    await renderPage(payload({ mode: "own" }));

    expect(
      screen.getByText(/No zones of your own yet, so Bingo's rates price every address/),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Add a zone" })).toBeTruthy();
  });

  it("says an address the shop does not cover is still priced by Bingo", async () => {
    await renderPage(payload({ mode: "own" }));

    expect(
      screen.getByText(/An address none of them covers is priced at Bingo's rate, so nothing ever goes unpriced/),
    ).toBeTruthy();
  });

  it("saves a flat rate typed in pounds as piastres", async () => {
    await renderPage(payload({ mode: "own", zones: [zone()], pricedZoneCount: 1 }));

    fireEvent.change(screen.getByLabelText("Amount for Cairo"), { target: { value: "52.50" } });
    fireEvent.click(screen.getByRole("button", { name: /save rate/i }));

    await waitFor(() =>
      expect(requestMock).toHaveBeenCalledWith(
        expect.objectContaining({
          method: "patch",
          url: expect.stringContaining("/api/shipping/zones/shop-1-cairo/rate"),
          data: { rateType: "flat", rateValue: 5250, perItemMinor: null, freeAboveMinor: null },
        }),
      ),
    );
  });

  it("words the shop's fallback as the arm that prices what nothing above covers", async () => {
    await renderPage(
      payload({
        mode: "own",
        zones: [zone(), zone({ key: "shop-1-rest", name: "Rest of Egypt", position: 1, isFallback: true, governorateIds: [] })],
        pricedZoneCount: 2,
      }),
    );

    expect(screen.getByText(/Prices every address no zone above covers/)).toBeTruthy();
  });

  it("warns when a zone above already prices one of this zone's governorates", async () => {
    await renderPage(
      payload({
        mode: "own",
        zones: [
          zone({ key: "shop-1-cairo", name: "Cairo", governorateIds: [1] }),
          zone({ key: "shop-1-centre", name: "Cairo centre", position: 1, governorateIds: [1, 2] }),
        ],
        pricedZoneCount: 2,
      }),
    );

    expect(
      screen.getByText(/Cairo is already priced by Cairo above, so this zone never prices it\./),
    ).toBeTruthy();
  });
});
