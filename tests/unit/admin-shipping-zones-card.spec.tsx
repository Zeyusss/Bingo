/**
 * @jest-environment jsdom
 */
// The admin delivery card: the list an admin edits, and the four states the table can be in.
//
// Three defects this file was written for, all found by driving /dashboard/shipping against a fresh
// table: the "Create the zone rows" control never rendered on an empty table, the empty table printed
// "Every zone has a price" above 27 governorates each saying a checkout to it cannot be priced, and
// after seeding every row read "NaN EGP" with the input showing "undefined".
//
// It now also holds the shape the card gained with the zone editor: a zone is edited where it is
// listed, its rate is typed in pounds or percent and saved as piastres or basis points, and a delete
// is confirmed before it happens.
import { render, screen, fireEvent, waitFor, cleanup } from "@testing-library/react";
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
const patchMock = jest.fn();
const postMock = jest.fn();
const deleteMock = jest.fn();
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: {
    get: (...a: any[]) => getMock(...a),
    post: (...a: any[]) => postMock(...a),
    patch: (...a: any[]) => patchMock(...a),
    put: jest.fn(),
    delete: (...a: any[]) => deleteMock(...a),
  },
  setLoggingOut: jest.fn(),
}));

import { ShippingZonesCard } from "../../apps/admin-ui/src/app/dashboard/shipping/ShippingZonesCard";

const governorate = (id: number) => ({ id, name: `Governorate ${id}`, nameAr: `محافظة ${id}` });
const governorates = [1, 2, 3].map(governorate);

const zone = (over: Record<string, unknown> = {}) => ({
  key: "greater-cairo",
  name: "Greater Cairo",
  governorateIds: [1],
  position: 0,
  isFallback: false,
  methodCount: 1,
  priced: true,
  rate: { name: "Standard delivery", rateType: "flat", rateValue: 4500, perItemMinor: null, freeAboveMinor: null },
  ...over,
});

const payload = (over: Record<string, unknown> = {}) => ({
  unpricedZoneCount: 0,
  zoneCount: 1,
  hasFallback: false,
  zones: [zone()],
  governorates,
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
  // The card reads on load; nothing is asserted until the read has answered and the card has
  // rendered it - the loading line is what the first paint shows, and a synchronous assertion between
  // the call and the paint reads the card mid-read.
  await waitFor(() => expect(getMock).toHaveBeenCalled());
  await waitFor(() => expect(screen.queryByText(/Reading the delivery table/)).toBeNull());
};

beforeEach(() => {
  jest.clearAllMocks();
  patchMock.mockResolvedValue({ data: { success: true } });
  postMock.mockResolvedValue({ data: { success: true } });
  deleteMock.mockResolvedValue({ data: { success: true } });
});

afterEach(() => cleanup());

describe("the delivery card", () => {
  it("leads with the number of zones that refuse a buyer", async () => {
    await renderCard(
      payload({
        unpricedZoneCount: 2,
        zones: [zone(), zone({ key: "delta", name: "Delta", position: 1, priced: false, rate: { name: "Standard delivery", rateType: "flat", rateValue: null, perItemMinor: null, freeAboveMinor: null } })],
      }),
    );

    expect(await screen.findByText(/2 zones with no rate/)).toBeTruthy();
  });

  it("prints a zone's rate in the unit an admin typed it in", async () => {
    await renderCard(payload());

    expect(screen.getByText(/45\.00 EGP/)).toBeTruthy();
  });

  it("prints a percentage rate as a percentage, with what it carries", async () => {
    await renderCard(
      payload({
        zones: [
          zone({
            rate: { name: "Standard delivery", rateType: "percent", rateValue: 500, perItemMinor: 300, freeAboveMinor: 20_000 },
          }),
        ],
      }),
    );

    expect(screen.getByText(/5\.00% of the order \+ 3\.00 EGP per item \+ free above 200\.00 EGP/)).toBeTruthy();
  });

  it("saves a flat rate typed in pounds as piastres", async () => {
    await renderCard(payload());

    const amount = screen.getByLabelText("Amount for Greater Cairo") as HTMLInputElement;
    fireEvent.change(amount, { target: { value: "52.50" } });
    fireEvent.click(screen.getByRole("button", { name: /save rate/i }));

    await waitFor(() =>
      expect(patchMock).toHaveBeenCalledWith("/admin/api/shipping-zones/greater-cairo/rate", {
        rateType: "flat",
        rateValue: 5250,
        perItemMinor: null,
        freeAboveMinor: null,
      }),
    );
  });

  it("creates a zone an admin names, from the screen rather than from a seed", async () => {
    await renderCard(payload());

    fireEvent.click(screen.getByRole("button", { name: /add a zone/i }));
    fireEvent.change(screen.getByLabelText("New zone name"), { target: { value: "Cairo centre" } });
    fireEvent.click(screen.getByLabelText("Cover Governorate 2 in the new zone"));
    fireEvent.click(screen.getByRole("button", { name: /create zone/i }));

    await waitFor(() =>
      expect(postMock).toHaveBeenCalledWith("/admin/api/shipping-zones", {
        name: "Cairo centre",
        governorateIds: [2],
        isFallback: false,
      }),
    );
  });

  it("asks before deleting a zone, and deletes on the second click", async () => {
    await renderCard(payload());

    fireEvent.click(screen.getByRole("button", { name: "Delete Greater Cairo" }));
    expect(deleteMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Confirm deleting Greater Cairo" }));
    await waitFor(() =>
      expect(deleteMock).toHaveBeenCalledWith("/admin/api/shipping-zones/greater-cairo"),
    );
  });

  it("moves a zone up the order, because the order decides which zone prices an address", async () => {
    await renderCard(payload({ zones: [zone(), zone({ key: "delta", name: "Delta", position: 1 })] }));

    fireEvent.click(screen.getByRole("button", { name: "Move Delta up" }));

    await waitFor(() =>
      expect(patchMock).toHaveBeenCalledWith("/admin/api/shipping-zones/delta/position", { direction: "up" }),
    );
  });

  it("says a governorate count once instead of a line per governorate", async () => {
    // An untouched table leaves every governorate uncovered, and the guard's own words are one
    // sentence each. Printed as they come that is twenty-seven amber lines saying the same thing, which
    // is a wall rather than a fact a person acts on: the count is the fact, two names are the example,
    // and the rest belong behind the disclosure.
    const many = Array.from({ length: 27 }, (_, index) => governorate(index + 1));
    await renderCard(
      payload({ unpricedZoneCount: 0, zones: [zone()], unzonedGovernorates: many }),
    );

    expect(screen.getByText("27 governorates in no zone")).toBeTruthy();
    expect(screen.getByText(/For example Governorate 1, Governorate 2 and 25 more/)).toBeTruthy();
    expect(screen.getByText("Show all 27")).toBeTruthy();
    // The lines the guard would have printed are not on the screen as prose.
    expect(screen.queryByText(/is in no zone, so a checkout cannot price/)).toBeNull();
  });

  it("names the governorates a pair's promise is about, not their ids", async () => {
    await renderCard(
      payload({
        missingPairs: [{ from: 11, to: 27 }],
        governorates: [
          { id: 11, name: "Matrouh", nameAr: "مطروح" },
          { id: 27, name: "South Sinai", nameAr: "جنوب سيناء" },
        ],
      }),
    );

    expect(screen.getByText(/Matrouh to South Sinai: 5 days \(the seed\)/)).toBeTruthy();
    expect(screen.queryByText(/11 to 27/)).toBeNull();
  });

  it("says so when a pair names a governorate this build has no name for", async () => {
    await renderCard(
      payload({
        missingPairs: [{ from: 11, to: 99 }],
        governorates: [{ id: 11, name: "Matrouh", nameAr: "مطروح" }],
      }),
    );

    expect(
      screen.getByText(/Matrouh to a governorate this build has no name for: 5 days/),
    ).toBeTruthy();
  });

  it("names the places a zone covers on the row, rather than only counting them", async () => {
    const named = [
      { id: 1, name: "Cairo", nameAr: "القاهرة" },
      { id: 2, name: "Giza", nameAr: "الجيزة" },
      { id: 3, name: "Qalyubia", nameAr: "القليوبية" },
      { id: 4, name: "Alexandria", nameAr: "الإسكندرية" },
      { id: 5, name: "Beheira", nameAr: "البحيرة" },
      { id: 6, name: "Kafr El-Sheikh", nameAr: "كفر الشيخ" },
      { id: 7, name: "Gharbia", nameAr: "الغربية" },
      { id: 8, name: "Menoufia", nameAr: "المنوفية" },
    ];
    await renderCard(
      payload({
        governorates: named,
        zones: [zone({ governorateIds: named.map((entry) => entry.id) })],
      }),
    );

    // Six names, then the remainder: "8 governorates" answered how many and never which.
    expect(
      screen.getByText(/Cairo, Giza, Qalyubia, Alexandria, Beheira, Kafr El-Sheikh \+2 more/),
    ).toBeTruthy();
    expect(screen.queryByText(/^8 governorates/)).toBeNull();
  });

  it("marks the rates the deploy seeded, and counts them above the list", async () => {
    // A fresh environment is priced from the deploy's defaults so it can sell on day one. Those figures
    // are provisional, and a provisional price that goes live quietly is a buyer charged a number
    // nobody chose - so the row says which ones they are.
    await renderCard(
      payload({
        zones: [
          // Exactly the seeded figure for greater-cairo.
          zone({
            key: "greater-cairo",
            name: "Greater Cairo",
            rate: { name: "Standard delivery", rateType: "flat", rateValue: 3500, perItemMinor: null, freeAboveMinor: null },
          }),
          // A figure somebody chose.
          zone({
            key: "delta",
            name: "Delta",
            position: 1,
            rate: { name: "Standard delivery", rateType: "flat", rateValue: 6000, perItemMinor: null, freeAboveMinor: null },
          }),
        ],
      }),
    );

    expect(screen.getAllByText(/seeded default/).length).toBe(1);
    expect(
      screen.getByText(/This is the figure the deploy seeded, not one anybody chose/),
    ).toBeTruthy();
    expect(screen.getByText(/1 of 2 zones/)).toBeTruthy();
  });

  it("marks nothing once every rate is one somebody chose", async () => {
    await renderCard(
      payload({
        zones: [
          zone({ key: "greater-cairo", name: "Greater Cairo", rate: { name: "Standard delivery", rateType: "flat", rateValue: 4000, perItemMinor: null, freeAboveMinor: null } }),
        ],
      }),
    );

    expect(screen.queryByText(/seeded default/)).toBeNull();
    expect(screen.queryByText(/zones still charge the figure the deploy seeded/)).toBeNull();
  });

  it("says nothing about missing pairs when the table has none", async () => {
    // A healthy table printed "The 0 pairs the carrier publishes no time for" above an empty list.
    await renderCard(payload({ missingPairs: [] }));

    expect(screen.queryByText(/pairs the carrier publishes no time for/)).toBeNull();
  });

  it("words the fallback row as the arm that prices what nothing above covers", async () => {
    await renderCard(
      payload({
        hasFallback: true,
        zones: [
          zone(),
          zone({ key: "rest-of-egypt", name: "Rest of Egypt", position: 1, isFallback: true, governorateIds: [] }),
        ],
      }),
    );

    // "0 governorates" reads as a broken row; the fallback's emptiness is the design.
    expect(screen.getByText(/Prices every governorate no zone above covers/)).toBeTruthy();
    expect(screen.queryByText(/0 governorates/)).toBeNull();
  });

  it("reads a zone authored with a country place, and its shadow, from the places it holds", async () => {
    // The row measured against a live table: a zone covering Egypt by country, written with no
    // governorate ids at all. Read by ids alone it said "Covers no governorate", and the governorate
    // zone beneath it was told nothing above had already priced it.
    await renderCard(
      payload({
        zones: [
          zone({
            key: "egypt",
            name: "Egypt by country",
            governorateIds: [],
            locations: [{ kind: "country", code: "EG" }],
          }),
          zone({ key: "greater-cairo", name: "Greater Cairo", position: 1, governorateIds: [1] }),
        ],
      }),
    );

    expect(screen.getByText(/^Egypt · /)).toBeTruthy();
    expect(screen.queryByText(/Covers no place/)).toBeNull();
    expect(
      screen.getByText(
        /Governorate 1 is already priced by Egypt by country above, so this zone never prices it\./,
      ),
    ).toBeTruthy();
  });

  it("names a postcode as a postcode, not as a governorate", async () => {
    // A postcode's code is not a governorate id, so the row has to say what the zone actually covers
    // rather than print the code where a governorate's name goes.
    await renderCard(
      payload({
        zones: [
          zone({
            key: "maadi-postcodes",
            name: "Maadi postcodes",
            governorateIds: [],
            locations: [{ kind: "postcode", code: "44519" }],
          }),
        ],
      }),
    );

    expect(screen.getByText(/^postcode 44519 · /)).toBeTruthy();
    expect(screen.queryByText(/Governorate 44519/)).toBeNull();
  });

  it("reads an empty places list as covering nothing, even when the ids beside it are not empty", async () => {
    // The row a half-finished migration leaves behind, and the one a later edit could silently
    // reprice: places deliberately emptied while the carrier's ids stayed. Falling through to the
    // ids because the list is empty would price every governorate they name, which is the quiet
    // repricing this fix exists to prevent.
    await renderCard(
      payload({
        zones: [zone({ key: "emptied", name: "Emptied", governorateIds: [1], locations: [] })],
      }),
    );

    expect(screen.getByText(/^Covers no place · /)).toBeTruthy();
    expect(screen.queryByText(/Governorate 1 · /)).toBeNull();
  });

  it("names the places the picker cannot tick, and keeps them through a save", async () => {
    // The loss this guards: the editor seeds its boxes from the ids, a country zone has none, and the
    // save sent an empty list - so renaming a zone emptied its coverage with no error and no sign
    // until a checkout stopped pricing places.
    await renderCard(
      payload({
        zones: [
          zone({
            key: "egypt",
            name: "Egypt by country",
            governorateIds: [],
            locations: [{ kind: "country", code: "EG" }],
          }),
        ],
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Edit Egypt by country" }));

    // Named rather than counted, and the grid says it is not what decides this zone's coverage.
    expect(screen.getByText(/covers Egypt, which this screen has no tick for/)).toBeTruthy();
    expect(screen.queryByText(/0 of 3 ticked/)).toBeNull();
    const boxes = screen.getAllByRole("checkbox", { name: /^Cover / });
    expect((boxes[0] as HTMLInputElement).disabled).toBe(true);

    fireEvent.change(screen.getByLabelText("Name for Egypt by country"), {
      target: { value: "Egypt" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save zone" }));

    await waitFor(() => expect(patchMock).toHaveBeenCalled());
    const [url, body] = patchMock.mock.calls[patchMock.mock.calls.length - 1];
    expect(url).toBe("/admin/api/shipping-zones/egypt");
    expect(body).toMatchObject({ name: "Egypt", isFallback: false });
    // Absent, not empty: an empty list is a zone that covers nothing, which is the loss itself.
    expect(body).not.toHaveProperty("governorateIds");
  });

  it("still sends the ticked governorates for a zone the grid can express", async () => {
    // The guard must not disarm ordinary editing: a zone whose places are all governorates is edited
    // exactly as before, ids and all.
    await renderCard(payload({ zones: [zone({ governorateIds: [1] })] }));

    fireEvent.click(screen.getByRole("button", { name: "Edit Greater Cairo" }));
    expect(screen.queryByText(/has no tick for/)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Save zone" }));

    await waitFor(() => expect(patchMock).toHaveBeenCalled());
    const [, body] = patchMock.mock.calls[patchMock.mock.calls.length - 1];
    expect(body.governorateIds).toEqual([1]);
  });

  it("filters the editor's governorates and lists the ticked ones first", async () => {
    const named = [
      { id: 1, name: "Cairo", nameAr: "القاهرة" },
      { id: 2, name: "Giza", nameAr: "الجيزة" },
      { id: 3, name: "Aswan", nameAr: "أسوان" },
    ];
    await renderCard(
      payload({
        governorates: named,
        zones: [zone({ governorateIds: [3] })],
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Edit Greater Cairo" }));

    // The zone's own governorate is third in the carrier's order and first in the grid.
    const boxes = screen.getAllByRole("checkbox", { name: /^Cover / });
    expect((boxes[0] as HTMLInputElement).getAttribute("aria-label")).toBe("Cover Aswan");

    // Typing narrows the list by name, and the Arabic name matches too.
    fireEvent.change(screen.getByLabelText("Filter governorates for Greater Cairo"), {
      target: { value: "asw" },
    });
    expect(screen.getAllByRole("checkbox", { name: /^Cover / })).toHaveLength(1);
    expect(screen.getByRole("checkbox", { name: "Cover Aswan" })).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Filter governorates for Greater Cairo"), {
      target: { value: "أسوان" },
    });
    expect(screen.getAllByRole("checkbox", { name: /^Cover / })).toHaveLength(1);
  });

  it("says when a zone above already prices one of its governorates, so the lower one never can", async () => {
    await renderCard(
      payload({
        governorates: [
          { id: 1, name: "Cairo", nameAr: "القاهرة" },
          { id: 2, name: "Giza", nameAr: "الجيزة" },
        ],
        zones: [
          zone({ key: "greater-cairo", name: "Greater Cairo", governorateIds: [1] }),
          zone({ key: "cairo-centre", name: "Cairo centre", position: 1, governorateIds: [1, 2] }),
        ],
      }),
    );

    // Ordering invites the mistake: the lower row looks like a working zone and never matches.
    expect(
      screen.getByText(/Cairo is already priced by Greater Cairo above, so this zone never prices it\./),
    ).toBeTruthy();
  });

  it("names the zone that actually prices a governorate, not the one directly above", async () => {
    // Three zones on one governorate: the first prices it, the other two never can. A map written
    // last-wins names the zone directly above the row, which prices nothing either - so the row would
    // send a person to the wrong row to fix it. The fixture is three deep on purpose: with one zone
    // above, first-wins and last-wins are the same answer and the case cannot see the difference.
    await renderCard(
      payload({
        governorates: [{ id: 1, name: "Cairo", nameAr: "القاهرة" }],
        zones: [
          zone({ key: "alpha", name: "Alpha", governorateIds: [1] }),
          zone({ key: "beta", name: "Beta", position: 1, governorateIds: [1] }),
          zone({ key: "gamma", name: "Gamma", position: 2, governorateIds: [1] }),
        ],
      }),
    );

    // Both losing rows name Alpha, because Alpha is what the matching uses.
    expect(
      screen.getAllByText(/Cairo is already priced by Alpha above, so this zone never prices it\./),
    ).toHaveLength(2);
    expect(screen.queryByText(/priced by Beta above/)).toBeNull();
  });

  it("says the table has no rows rather than that every zone has a rate", async () => {
    await renderCard(
      payload({
        zoneCount: 0,
        unpricedZoneCount: 0,
        zones: [],
        unzonedGovernorates: governorates,
      }),
    );

    expect(screen.getByText(/No zone rows yet/)).toBeTruthy();
    expect(screen.getByRole("button", { name: /create the zone rows/i })).toBeTruthy();
  });
});
