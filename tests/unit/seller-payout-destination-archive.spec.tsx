/**
 * @jest-environment jsdom
 */
// Archiving a destination from the row that names it.
//
// The route was there and nothing called it. What this pins is the two-step control: the
// confirmation names the destination and says what archiving does not do (money already
// requested keeps going to it), the request goes to the id, and the page re-reads rather than
// rendering the response - the same rule the create form follows, because a row rendered from
// a 200 body is a row that can disagree with the next read.
//
// The refusal case is the one worth having: the route refuses while a withdrawal on this
// destination is unfinished, and the seller must read that sentence here rather than as a
// silent no-op.
jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));

jest.mock("apps/seller-ui/src/utils/reauth-prompt", () => ({
  __esModule: true,
  reauthWasDeclined: jest.fn(() => false),
}));

import { render, cleanup, fireEvent, waitFor, screen } from "@testing-library/react";
import axiosInstance from "apps/seller-ui/src/utils/axiosInstance";
import { reauthWasDeclined } from "apps/seller-ui/src/utils/reauth-prompt";
import { PayoutDestinationArchive } from "../../apps/seller-ui/src/app/(routes)/dashboard/withdrawals/PayoutDestinationArchive";

const http = axiosInstance as any;
const declined = reauthWasDeclined as any;

const setup = (onArchived = jest.fn()) => {
  render(<PayoutDestinationArchive destinationId="dest-1" label="Vodafone Cash · •••• 4750" onArchived={onArchived} />);
  return onArchived;
};

beforeEach(() => {
  jest.clearAllMocks();
  declined.mockReturnValue(false);
  http.delete.mockResolvedValue({ status: 200, data: { success: true } });
});

afterEach(cleanup);

describe("archiving a payout destination", () => {
  it("asks first, and names the destination and what archiving does not do", () => {
    const onArchived = setup();

    fireEvent.click(screen.getByRole("button", { name: /archive this destination/i }));

    // Nothing has been sent by asking.
    expect(http.delete).not.toHaveBeenCalled();
    expect(screen.getByText(/Archive Vodafone Cash · •••• 4750\?/)).toBeTruthy();
    expect(screen.getByText(/Money already requested keeps going to it/)).toBeTruthy();
    expect(onArchived).not.toHaveBeenCalled();
  });

  it("archives by id and re-reads rather than rendering the response", async () => {
    const onArchived = setup();

    fireEvent.click(screen.getByRole("button", { name: /archive this destination/i }));
    fireEvent.click(screen.getByRole("button", { name: /archive it/i }));

    await waitFor(() => expect(http.delete).toHaveBeenCalledWith("/order/api/seller/payout-destinations/dest-1"));
    await waitFor(() => expect(onArchived).toHaveBeenCalledTimes(1));
  });

  it("shows the route's sentence when an unfinished withdrawal freezes the row", async () => {
    http.delete.mockRejectedValueOnce({
      response: { status: 409, data: { message: "This destination has a withdrawal that has not finished." } },
    });
    const onArchived = setup();

    fireEvent.click(screen.getByRole("button", { name: /archive this destination/i }));
    fireEvent.click(screen.getByRole("button", { name: /archive it/i }));

    expect((await screen.findByRole("alert")).textContent).toBe(
      "This destination has a withdrawal that has not finished.",
    );
    expect(onArchived).not.toHaveBeenCalled();
  });

  it("says nothing when the password prompt was declined", async () => {
    declined.mockReturnValue(true);
    http.delete.mockRejectedValueOnce({ response: { status: 403, data: { code: "REAUTH_REQUIRED" } } });
    const onArchived = setup();

    fireEvent.click(screen.getByRole("button", { name: /archive this destination/i }));
    fireEvent.click(screen.getByRole("button", { name: /archive it/i }));

    await waitFor(() => expect(http.delete).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(onArchived).not.toHaveBeenCalled();
  });

  it("lets the seller change their mind without a request", () => {
    const onArchived = setup();

    fireEvent.click(screen.getByRole("button", { name: /archive this destination/i }));
    fireEvent.click(screen.getByRole("button", { name: /keep it/i }));

    expect(http.delete).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /archive this destination/i })).toBeTruthy();
    expect(onArchived).not.toHaveBeenCalled();
  });
});
