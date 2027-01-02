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

    // The pill card says what the control does; what the prices are is the table's sentence, next to
    // the numbers. Two explanations that nearly agree is one too many.
    expect(screen.getByText(/Switch to your own to set your own zones and prices/)).toBeTruthy();
    expect(screen.queryByText(/Bingo's rates price every address for this shop/)).toBeNull();
    // Told before they switch, not after: a shop on its own delivery cannot take cash, and the seller
    // is the one who has to know that before the choice rather than after it.
    expect(screen.getByText(/Your own delivery needs prepaid payment/)).toBeTruthy();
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

  it("still says how orders are paid when a seller comes back to an own-rates shop", async () => {
    // Not only at the moment of switching: a seller who switched last week and returns to change a
    // rate is told here why cash orders for their products are refused.
    await renderPage(payload({ mode: "own", zones: [zone()], pricedZoneCount: 1 }));

    expect(screen.getByText(/Orders are paid online, never in cash/)).toBeTruthy();
  });

  it("says an address the shop does not cover is still priced by Bingo", async () => {
    await renderPage(payload({ mode: "own" }));

    expect(
      screen.getByText(/An address none of them covers is priced at Bingo's rate, so nothing ever goes unpriced/),
    ).toBeTruthy();
  });

  it("shows Bingo's own table, read-only, on the state most sellers see first", async () => {
    // The default state used to be a pill row and one sentence. A seller should be able to read what
    // they are charged today before deciding to change it - and the rows are not a control, so they
    // carry no buttons that would look broken if they were greyed out.
    await renderPage(
      payload({
        mode: "platform",
        platformZones: [
          zone({
            key: "greater-cairo",
            name: "Greater Cairo",
            governorateIds: [1],
            locations: [{ kind: "governorate", code: "1" }],
          }),
          zone({
            key: "rest-of-egypt",
            name: "Rest of Egypt",
            position: 1,
            isFallback: true,
            governorateIds: [],
            locations: [],
          }),
        ],
      }),
    );

    expect(screen.getByText(/Bingo's prices for this shop/)).toBeTruthy();
    expect(screen.getByText("Greater Cairo")).toBeTruthy();
    expect(screen.getByText("Cairo")).toBeTruthy();
    expect(screen.getAllByText(/45\.00 EGP/).length).toBeGreaterThan(0);
    // Said once above the table rather than on every row: six repetitions of the same tag is the kind
    // of thing that makes a screen look generated.
    expect(screen.getAllByText(/read-only/).length).toBe(1);
    expect(screen.queryByRole("button", { name: /^Edit / })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Delete / })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Move / })).toBeNull();
  });

  it("names a country rather than printing its code", async () => {
    await renderPage(
      payload({
        mode: "platform",
        platformZones: [
          zone({
            key: "kenya",
            name: "Kenya only",
            governorateIds: [],
            locations: [{ kind: "country", code: "KE" }],
          }),
        ],
      }),
    );

    expect(screen.getByText("Kenya")).toBeTruthy();
    expect(screen.queryByText(/country KE/)).toBeNull();
  });

  it("puts the coverage and the rate on their own lines, under a name that outranks them", async () => {
    await renderPage(
      payload({
        mode: "own",
        zones: [zone({ name: "Cairo only", governorateIds: [1], locations: [{ kind: "governorate", code: "1" }] })],
        pricedZoneCount: 1,
      }),
    );

    const coverage = screen.getByText("Cairo");
    const rate = screen.getByText("45.00 EGP");
    // Separate lines: sharing one line with a middot is how a long name and a long rate sentence ran
    // into the buttons beside them.
    expect(coverage).not.toBe(rate);
    expect(coverage.contains(rate)).toBe(false);
    expect(rate.contains(coverage)).toBe(false);
  });

  it("writes the unit inside every rate box, and keeps the free-above empty state empty", async () => {
    await renderPage(payload({ mode: "own", zones: [zone()], pricedZoneCount: 1 }));
    fireEvent.click(screen.getByRole("button", { name: "Edit Cairo" }));

    // A box holding 50.00 and nothing else could be pounds, piastres or a percentage.
    expect(screen.getByText("EGP")).toBeTruthy();
    expect(screen.getByText("EGP per item")).toBeTruthy();

    // The free-above box reads empty until a figure is typed. `0.00` beside "ships free" offered the
    // one value that waives the fee on every order, because the waiver is goods >= threshold and goods
    // are always >= 0 - and the sentence around it said free delivery was on.
    const freeAbove = screen.getByLabelText("Free above amount for Cairo") as HTMLInputElement;
    expect(freeAbove.placeholder).toBe("none");
    expect(screen.queryByText("EGP and above ships free")).toBeNull();

    fireEvent.change(freeAbove, { target: { value: "500" } });
    expect(screen.getByText("EGP and above ships free")).toBeTruthy();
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
