/**
 * @jest-environment jsdom
 */
// The "Create the zone rows" button did nothing on a running stack: no request to the seed route, no
// step-up dialog, no console error, and the audit still read zoneCount 0 afterwards. The route itself
// worked - a direct POST returned 200 and created five zones.
//
// The cause is one line. `useAdminStepUp()` is `useContext`, and it was called inside the mutation's
// callback rather than during render, the way the two rows that work call it. A hook called from a
// callback runs with no dispatcher and throws inside `mutationFn`; react-query swallowed it because
// there was no onError and the card had no branch for a failure, so the click answered nothing.
//
// This file does NOT mock the step-up module, which is the point: the previous cases mock it to a
// plain function, and a plain function cannot fail the way a hook does. Here the real one is used.
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

jest.mock("sonner", () => ({ toast: { success: jest.fn(), error: jest.fn(), info: jest.fn() } }));
jest.mock("next/navigation", () => ({
  usePathname: () => "/dashboard/shipping",
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
}));

const getMock = jest.fn();
const postMock = jest.fn();
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: {
    get: (...a: any[]) => getMock(...a),
    post: (...a: any[]) => postMock(...a),
    patch: jest.fn(),
    put: jest.fn(),
    delete: jest.fn(),
  },
  setLoggingOut: jest.fn(),
}));

import { ShippingZonesCard } from "../../apps/admin-ui/src/app/dashboard/shipping/ShippingZonesCard";

const governorate = (id: number) => ({ id, name: `Governorate ${id}`, nameAr: `محافظة ${id}` });

// A fresh table: no zones, every governorate unzoned. That is the state the create control exists for.
const emptyTable = {
  unpricedZoneCount: 0,
  zoneCount: 0,
  hasFallback: false,
  zones: [],
  governorates: Array.from({ length: 27 }, (_, index) => governorate(index + 1)),
  unzonedGovernorates: Array.from({ length: 27 }, (_, index) => governorate(index + 1)),
  missingPairs: [],
  seededDefaultParcelsDays: 3,
  overrides: [],
  problems: [],
};

const mount = () => {
  getMock.mockResolvedValue({ data: emptyTable });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ShippingZonesCard />
    </QueryClientProvider>,
  );
};

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

describe("the create-zone-rows control", () => {
  it("issues the seed request when it is clicked", async () => {
    postMock.mockResolvedValue({ data: { created: 5 } });
    mount();

    const button = await screen.findByRole("button", { name: /create the zone rows/i });
    fireEvent.click(button);

    await waitFor(() => expect(postMock).toHaveBeenCalledWith("/admin/api/shipping-zones/seed", {}));
  });

  it("says the rows were not created when the request fails, instead of answering nothing", async () => {
    postMock.mockRejectedValue(new Error("the delivery table refused the write"));
    mount();

    const button = await screen.findByRole("button", { name: /create the zone rows/i });
    fireEvent.click(button);

    expect(await screen.findByText(/The zone rows were not created/)).toBeTruthy();
    expect(screen.getByText(/the delivery table refused the write/)).toBeTruthy();
  });
});
