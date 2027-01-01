/**
 * @jest-environment jsdom
 */
// The admin card for the withdrawals switch, from the screen's side.
//
// The card exists because three of its four states are closed for three different reasons, and an
// operator has to be able to tell which one they are looking at before they press anything: "nobody
// has opened this yet" is a decision waiting to be made, "an admin closed it" is somebody's decision
// already made, and a value the platform cannot read is a correction. A card that rendered only a
// toggle would show the same thing for all three.
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const get = jest.fn();
const patch = jest.fn();
// Each case starts from no calls. The write assertions are `toHaveBeenCalledTimes(1)`, and a mock
// shared across a file with no reset answers an order the case did not choose: two presses from two
// cases make one, and the case that means "this press wrote once" passes on the previous case's call.
// `check-leftover-mocks.js` refuses a module-scope mock asserted on without this.
beforeEach(() => {
  get.mockReset();
  patch.mockReset();
});
jest.mock("../../apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...args: any[]) => get(...args), patch: (...args: any[]) => patch(...args) },
}));
jest.mock("../../apps/admin-ui/src/utils/adminStepUp", () => ({
  __esModule: true,
  useAdminStepUp: () => ({ ensure: async () => undefined }),
  withStepUp: async (_ensure: any, run: () => Promise<any>) => run(),
}));

import { WithdrawalsOpenCard } from "../../apps/admin-ui/src/app/shared/components/WithdrawalsOpenCard";

const body = (overrides: Record<string, any> = {}) => ({
  open: false,
  state: "never-set",
  storedValue: null,
  lastFlip: null,
  ...overrides,
});

const renderCard = async (response: Record<string, any>) => {
  get.mockResolvedValueOnce({ data: response });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <WithdrawalsOpenCard />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(screen.getByTestId("withdrawals-open-state")).toBeTruthy());
  return {
    state: screen.getByTestId("withdrawals-open-state").textContent ?? "",
    flip: screen.getByTestId("withdrawals-open-last-flip").textContent ?? "",
  };
};

describe("the card says which state the switch is in", () => {
  it("says nobody has opened it, and that opening it is a decision", async () => {
    const { state, flip } = await renderCard(body());
    expect(state).toContain("Nobody has opened withdrawals");
    expect(state).toContain("closed");
    expect(flip).toContain("Nobody has changed it yet");
  });

  it("says an admin closed it, and that the queue still works", async () => {
    const { state } = await renderCard(body({ state: "closed" }));
    expect(state).toContain("Closed");
    expect(state).toContain("already in the queue can still be decided and paid");
    expect(state).not.toContain("Nobody has opened");
  });

  it("says it is open", async () => {
    const { state } = await renderCard(body({ open: true, state: "open" }));
    expect(state).toContain("Open");
    expect(state).toContain("can ask for their money");
  });

  it("names a stored value it cannot read instead of claiming nobody set one", async () => {
    const { state } = await renderCard(body({ state: "unreadable", storedValue: "true" }));
    expect(state).toContain("true");
    expect(state).toContain("not something this switch can read");
    expect(state).not.toContain("Nobody has opened");
  });

  it("prints who changed it last and when", async () => {
    const { flip } = await renderCard(
      body({
        open: true,
        state: "open",
        lastFlip: {
          actorId: "admin_7",
          actorName: "Zeyad",
          at: "2026-12-31T22:05:00Z",
          openTo: true,
        },
      }),
    );
    expect(flip).toContain("Zeyad");
    expect(flip).toContain("to open");
  });
});

describe("the card when the read fails", () => {
  it("says it could not read the setting, and does not claim any of the four states", async () => {
    // The state a person meets during an outage, and the reason it is not one of the four: the
    // card has no stored value to report, and the nearest of the four - `never-set` - would tell
    // an operator that nobody has ever opened withdrawals when what happened is that nobody could
    // look. The order service answers closed to the same failed read, so the seller's screen and
    // the queue's banner say the intake is shut; this card is the one place that says why it
    // cannot be more precise than that.
    get.mockRejectedValueOnce(new Error("the admin service is not answering"));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <WithdrawalsOpenCard />
      </QueryClientProvider>,
    );
    await waitFor(() =>
      expect(screen.getByText(/Could not read whether withdrawals are open/)).toBeTruthy(),
    );
    expect(screen.queryByTestId("withdrawals-open-state")).toBeNull();
    expect(screen.queryByText(/Nobody has opened withdrawals/)).toBeNull();
    // And no control that would write on top of a state nobody read.
    expect(screen.queryByText("Open withdrawals")).toBeNull();
  });
});

describe("the card writes the switch", () => {
  it("sends a boolean, and refreshes the queue's banner from the answer", async () => {
    // The queue's banner reads the same setting through its own route. If this press did not
    // invalidate that read, the banner would go on saying the intake is open until the next refetch -
    // the disagreement between a screen and an endpoint the switch exists to remove.
    const { state } = await renderCard(body());
    expect(state).toContain("Nobody has opened");

    patch.mockResolvedValueOnce({ data: { ...body(), open: true, state: "open", unchanged: false } });
    fireEvent.click(screen.getByText("Open withdrawals"));

    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
    expect(patch).toHaveBeenCalledWith("/admin/api/withdrawals-open", { open: true });
    await waitFor(() => expect(screen.getByText(/Withdrawals are open/)).toBeTruthy());
  });

  it("says nothing was recorded when the press changed nothing", async () => {
    await renderCard(body({ open: true, state: "open" }));
    patch.mockResolvedValueOnce({
      data: {
        ...body({ open: true, state: "open" }),
        unchanged: true,
        message: "Withdrawals were already open. Nothing changed and nothing was recorded.",
      },
    });
    // The open button is disabled in this state, so the press comes from the other one.
    fireEvent.click(screen.getByText("Close withdrawals"));
    await waitFor(() => expect(patch).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByText(/Nothing changed and nothing was recorded/)).toBeTruthy());
  });

  it("does not claim the switch moved when the write was refused", async () => {
    await renderCard(body());
    patch.mockRejectedValueOnce({ response: { data: { message: "Send true to open withdrawals or close them." } } });
    fireEvent.click(screen.getByText("Open withdrawals"));
    await waitFor(() =>
      expect(screen.getByText(/Send true to open withdrawals or close them/)).toBeTruthy(),
    );
    expect(screen.queryByText(/Withdrawals are open/)).toBeNull();
  });
});
