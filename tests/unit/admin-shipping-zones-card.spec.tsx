/**
 * @jest-environment jsdom
 */
// The admin delivery card, in the states a real database puts it in.
//
// Three defects, found by driving /dashboard/shipping against a fresh table and reported as one:
//
// 1. The "Create the zone rows" control rendered only when the read was "empty", and empty was
//    spelled "no unpriced zones and no unzoned governorates". A fresh database has no rows AND all
//    27 governorates unzoned, so that was never true and the one control that gets an admin from
//    empty to priced never appeared.
// 2. The same state printed "Every zone has a price, so no destination is refused for want of one."
//    directly above 27 governorates each saying a checkout to it cannot be priced. Both cannot be
//    true.
// 3. After seeding, every row read "NaN EGP" with the input showing "undefined", because the payload
//    carried no price field for an unpriced zone and `undefined === null` is false.
//
// Each case renders the card against a payload shaped like the route's, so it fails if the state it
// names comes back.
import { render, screen, waitFor, cleanup } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn(), info: jest.fn() } }));
jest.mock("next/navigation", () => ({
  usePathname: () => "/dashboard/shipping",
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
}));
jest.mock("apps/admin-ui/src/utils/adminStepUp", () => ({
  __esModule: true,
  useAdminStepUp: () => ({ ensure: jest.fn() }),
  withStepUp: (_ensure: unknown, run: () => Promise<unknown>) => run(),
}));

const getMock = jest.fn();
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: {
    get: (...a: any[]) => getMock(...a),
    post: jest.fn(),
    patch: jest.fn(),
    put: jest.fn(),
    delete: jest.fn(),
  },
  setLoggingOut: jest.fn(),
}));

import { ShippingZonesCard } from "../../apps/admin-ui/src/app/dashboard/shipping/ShippingZonesCard";

const governorate = (id: number) => ({ id, name: `Governorate ${id}`, nameAr: `محافظة ${id}` });

const payload = (over: Record<string, unknown>) => ({
  unpricedZoneCount: 0,
  zoneCount: 0,
  unpricedZones: [],
  unzonedGovernorates: [],
  missingPairs: [],
  seededDefaultParcelsDays: 5,
  overrides: [],
  problems: [],
  ...over,
});

const renderCard = async (body: Record<string, unknown>) => {
  getMock.mockResolvedValue({ data: body });
  render(
    <QueryClientProvider
      client={
        new QueryClient({
          defaultOptions: { queries: { retry: false, gcTime: Infinity, refetchInterval: false } },
        })
      }
    >
      <ShippingZonesCard />
    </QueryClientProvider>,
  );
  // The card reads on load; nothing is asserted until the read has answered.
  await waitFor(() => expect(getMock).toHaveBeenCalled());
};

beforeEach(() => {
  getMock.mockReset();
});

afterEach(() => {
  cleanup();
});

describe("the delivery card", () => {
  it("offers to create the rows when the table is empty, and does not claim every zone has a price", async () => {
    await renderCard(
      payload({ zoneCount: 0, unzonedGovernorates: [governorate(1), governorate(2)] }),
    );

    // The control the screen needed: without it an admin cannot get from empty to priced at all.
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /create the zone rows/i })).toBeTruthy(),
    );
    // And the sentence that was false in this state.
    expect(screen.queryByText(/every zone has a price/i)).toBeNull();
    expect(screen.getByText(/no zone rows yet/i)).toBeTruthy();
  });

  it("drops the create control once the rows exist and every zone is priced", async () => {
    await renderCard(
      payload({
        zoneCount: 2,
        unpricedZoneCount: 0,
        unzonedGovernorates: [],
      }),
    );

    await waitFor(() =>
      expect(
        screen.getByText("Every zone has a price, so no destination is refused for want of one."),
      ).toBeTruthy(),
    );
    expect(screen.queryByRole("button", { name: /create the zone rows/i })).toBeNull();
  });

  it("prints an unpriced row as unpriced, never as NaN EGP", async () => {
    // The row is shaped the way the payload that produced the defect shaped it: no price field at
    // all. `undefined === null` is false, so the row took the priced branch and printed NaN with
    // "undefined" in the box. The route now sends the field as null; the card has to read both.
    await renderCard(
      payload({
        zoneCount: 2,
        unpricedZoneCount: 1,
        unpricedZones: [
          { key: "greater-cairo", name: "Greater Cairo" },
          { key: "delta", name: "Delta", priceMinor: 7_500 },
        ],
        unzonedGovernorates: [],
      }),
    );

    await waitFor(() => expect(screen.getByText("Greater Cairo")).toBeTruthy());
    expect(screen.getByText(/no price set - orders to this zone are refused/i)).toBeTruthy();
    expect(screen.queryByText(/NaN/)).toBeNull();
    // The box starts blank, not with the word "undefined" in it.
    const box = screen.getByLabelText(/price for greater cairo in piastres/i) as HTMLInputElement;
    expect(box.value).toBe("");
    // And a priced row beside it still prints its figure, so the fix is not "call everything
    // unpriced".
    expect(screen.getByText("75.00 EGP")).toBeTruthy();
  });
});
