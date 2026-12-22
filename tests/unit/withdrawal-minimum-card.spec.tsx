/**
 * @jest-environment jsdom
 */
// The admin card for the withdrawal minimum, from the screen's side.
//
// The point of the card is that two states must not look the same: a minimum of zero is a decision
// and no value at all means the default is in force. A card that rendered the number alone would
// show "0" and an empty box, and an admin who chose zero could not tell whether their decision had
// been saved or whether the default was about to be applied over it - so the case asserts the
// sentence for each of the three states, not only the field's value.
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

import { WithdrawalMinimumCard } from "../../apps/admin-ui/src/app/shared/components/WithdrawalMinimumCard";

const body = (overrides: Record<string, any> = {}) => ({
  minimumMinor: 10_000,
  stored: false,
  neverSet: true,
  noMinimum: false,
  invalidStoredMinimum: null,
  defaultMinimumMinor: 10_000,
  maxMinimumMinor: 10_000_000,
  ...overrides,
});

const renderCard = async (response: Record<string, any>) => {
  get.mockResolvedValueOnce({ data: response });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <WithdrawalMinimumCard />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(screen.getByTestId("withdrawal-minimum-state")).toBeTruthy());
  return screen.getByTestId("withdrawal-minimum-state").textContent ?? "";
};

describe("the card says which state the setting is in", () => {
  it("says the default is in force when nobody has set one", async () => {
    const text = await renderCard(body());
    expect(text).toContain("Nobody has set this");
    expect(text).toContain("100.00 EGP");
    expect(text).toContain("Type 0");
  });

  it("says zero is a choice, not an absence", async () => {
    // The case the whole card exists for: the same number, a different sentence.
    const text = await renderCard(
      body({ minimumMinor: 0, stored: true, neverSet: false, noMinimum: true }),
    );
    expect(text).toContain("No minimum");
    expect(text).toContain("you chose");
    expect(text).not.toContain("Nobody has set this");
  });

  it("says a figure is in force and that it applies to every rail", async () => {
    const text = await renderCard(
      body({ minimumMinor: 250_000, stored: true, neverSet: false, noMinimum: false }),
    );
    expect(text).toContain("2500.00 EGP");
    expect(text).toContain("every payout rail");
  });

  it("names a stored value it cannot use instead of claiming nobody set one", async () => {
    const text = await renderCard(body({ invalidStoredMinimum: 25_000_000 }));
    expect(text).toContain("not a figure this platform accepts");
    expect(text).toContain("250000.00 EGP");
  });
});

describe("saving", () => {
  it("posts the figure as piastres and says what changed", async () => {
    get.mockResolvedValueOnce({ data: body({ minimumMinor: 250_000, stored: true, neverSet: false }) });
    patch.mockResolvedValueOnce({ data: body({ minimumMinor: 0, stored: true, neverSet: false, noMinimum: true }) });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <WithdrawalMinimumCard />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("withdrawal-minimum-state")).toBeTruthy());

    const field = screen.getByLabelText("Smallest withdrawal") as HTMLInputElement;
    fireEvent.change(field, { target: { value: "0" } });
    fireEvent.click(screen.getByText("Save minimum"));

    await waitFor(() => expect(patch).toHaveBeenCalled());
    expect(patch).toHaveBeenCalledWith("/admin/api/withdrawal-minimum", { minimumMinor: "0" });
    await waitFor(() => expect(screen.getByText(/There is no minimum now/)).toBeTruthy());
  });
});

describe("a read that answered nothing", () => {
  it("says it could not read the setting rather than rendering a zero", async () => {
    // The payments page has other cards, and an interceptor-level mock in another spec answers the
    // list without answering this - which is how this arm was found: three suites red on
    // "Cannot read properties of undefined". A card that read `undefined` as a minimum of zero
    // would tell an admin the platform has no floor when nobody knows what it has.
    get.mockResolvedValueOnce({ data: undefined });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <WithdrawalMinimumCard />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(screen.getByText(/Could not read the withdrawal minimum/)).toBeTruthy());
    expect(screen.queryByTestId("withdrawal-minimum-state")).toBeNull();
  });
});
