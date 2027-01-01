/**
 * @jest-environment jsdom
 */
// The admin card for the payout destination hold, from the screen's side.
//
// The row this closes: the hold landed as a column with a default and no door, so the number that
// decides how long a seller has to notice an account takeover could not be moved by anyone. The
// card is the door, and what it has to carry is the three states - nobody has set one, somebody
// chose a figure, or the column holds a number the band refuses - because a card that printed the
// number alone would show a default as a decision and a refused value as the rule.
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const get = jest.fn();
const patch = jest.fn();
jest.mock("../../apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...args: any[]) => get(...args), patch: (...args: any[]) => patch(...args) },
}));
jest.mock("../../apps/admin-ui/src/utils/adminStepUp", () => ({
  __esModule: true,
  useAdminStepUp: () => ({ ensure: async () => undefined }),
  withStepUp: async (_ensure: any, run: () => Promise<any>) => run(),
}));

import { PayoutDestinationHoldCard } from "../../apps/admin-ui/src/app/shared/components/PayoutDestinationHoldCard";

const body = (overrides: Record<string, any> = {}) => ({
  holdDays: 5,
  stored: false,
  neverSet: true,
  invalidStoredHold: null,
  defaultHoldDays: 5,
  minHoldDays: 1,
  maxHoldDays: 30,
  ...overrides,
});

const renderCard = async (response: Record<string, any>) => {
  get.mockResolvedValueOnce({ data: response });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <PayoutDestinationHoldCard />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(screen.getByTestId("payout-destination-hold-state")).toBeTruthy());
  return screen.getByTestId("payout-destination-hold-state").textContent ?? "";
};

describe("the card says which state the hold is in", () => {
  it("says the default is in force when nobody has set one", async () => {
    const text = await renderCard(body());
    expect(text).toContain("Nobody has set this");
    expect(text).toContain("5 days");
    expect(text).toContain("calendar days");
  });

  it("says the figure when one was chosen, and that it is counted in calendar days in Cairo", async () => {
    const text = await renderCard(body({ holdDays: 12, stored: true, neverSet: false }));
    expect(text).toContain("12 days");
    expect(text).not.toContain("Nobody has set this");
    expect(text).toContain("Cairo");
  });

  it("names a stored value the band refuses instead of printing it as the rule", async () => {
    // A row seeded in hours: 240 is outside a 1-to-30 band of days. Printing it would tell an
    // admin the platform holds destinations for 240 days.
    const text = await renderCard(
      body({ holdDays: 5, stored: false, neverSet: true, invalidStoredHold: 240 }),
    );
    expect(text).toContain("240 days");
    expect(text).toContain("is not a figure this platform accepts");
    expect(text).toContain("5 days");
  });

  it("says it could not read the setting rather than showing a hold of zero", async () => {
    get.mockRejectedValueOnce(new Error("boom"));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <PayoutDestinationHoldCard />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(screen.getByText(/Could not read the payout destination hold/)).toBeTruthy());
  });

  it("says the hold was not saved, and why, when the write is refused", async () => {
    // The arm renders correctly and nothing pinned it: a card that answered a refused write with
    // silence would leave an admin believing a hold had moved when it had not - on the one setting
    // whose whole purpose is to delay a payout.
    await renderCard(body());
    patch.mockRejectedValueOnce({
      response: { data: { message: "The hold has to be a whole number of days from 1 to 30." } },
    });

    fireEvent.change(screen.getByLabelText("New payout destination hold"), { target: { value: "0" } });
    fireEvent.click(screen.getByText("Save hold"));

    await waitFor(() =>
      expect(screen.getByText(/The hold has to be a whole number of days from 1 to 30\./)).toBeTruthy(),
    );
    expect(screen.queryByText(/^Saved\./)).toBeNull();
  });

  it("says why the hold exists and what a change does not touch", async () => {
    // The two sentences the reviewer found missing: an admin who sets one day - the most
    // consequential choice in the band - has to be told what they shortened, and that a destination
    // already on hold keeps its date rather than being re-dated by the change.
    await renderCard(body());
    expect(screen.getByTestId("payout-destination-hold-why").textContent).toContain("takeover");
    expect(screen.getByTestId("payout-destination-hold-scope").textContent).toContain(
      "one already on hold keeps the date it was given",
    );
  });

  it("saves the figure the admin typed", async () => {
    await renderCard(body());
    patch.mockResolvedValueOnce({ data: body({ holdDays: 9, stored: true, neverSet: false }) });

    fireEvent.change(screen.getByLabelText("New payout destination hold"), { target: { value: "9" } });
    fireEvent.click(screen.getByText("Save hold"));

    await waitFor(() => expect(patch).toHaveBeenCalledWith("/admin/api/payout-destination-hold", { holdDays: "9" }));
    // One fact, once: the save line says what the save did to the future, and the state line above
    // it already says what the hold now is. It used to say the hold twice, a line apart.
    await waitFor(() =>
      expect(screen.getByText(/Saved\. Destinations added or changed from now on wait 9 days/)).toBeTruthy(),
    );
  });
});
