/**
 * @jest-environment jsdom
 */
// The seller's add-destination form, pinned against the rule the route itself uses.
//
// The point of this suite is not the markup. It is that the form asks
// `destinationRefusal` - the function the create route calls - and shows the sentence that
// function returns, so the seller reads here exactly what the server would have answered.
// The cases below therefore compute their expected sentence by calling the same function
// rather than typing it out: a copy of the wording in this file would pass while the shared
// rule moved underneath it, which is the failure this pins against.
import { destinationRefusal } from "@packages/utils/seller-payout-destinations";

jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));

jest.mock("apps/seller-ui/src/utils/reauth-prompt", () => ({
  __esModule: true,
  reauthWasDeclined: jest.fn(() => false),
}));

// The toast is the surface that outlives the form, so it is the one this suite has to be able to
// see. Mocked at the module rather than through a provider: the provider needs a mounted tree, and
// the case below is precisely the one where there is no tree.
jest.mock("react-hot-toast", () => ({
  __esModule: true,
  toast: { error: jest.fn(), success: jest.fn() },
}));

import { render, cleanup, fireEvent, waitFor, screen, act } from "@testing-library/react";
import { toast } from "react-hot-toast";
import axiosInstance from "apps/seller-ui/src/utils/axiosInstance";
import { reauthWasDeclined } from "apps/seller-ui/src/utils/reauth-prompt";
import { PayoutDestinationForm } from "../../apps/seller-ui/src/app/(routes)/dashboard/withdrawals/PayoutDestinationForm";

const http = axiosInstance as any;
const declined = reauthWasDeclined as any;

const fill = (values: { holder?: string; identifier?: string; label?: string }) => {
  fireEvent.change(screen.getByLabelText(/name on the account/i), { target: { value: values.holder ?? "Zeyad Mohamed" } });
  fireEvent.change(screen.getByLabelText(/wallet number/i), { target: { value: values.identifier ?? "" } });
  fireEvent.change(screen.getByLabelText(/name this destination/i), { target: { value: values.label ?? "Vodafone" } });
};

const submit = () => fireEvent.click(screen.getByRole("button", { name: /save destination/i }));

beforeEach(() => {
  jest.clearAllMocks();
  declined.mockReturnValue(false);
  http.post.mockResolvedValue({ status: 201, data: { destination: { id: "d1" } } });
});

afterEach(cleanup);

describe("adding a payout destination", () => {
  it("shows the route's own refusal sentence and sends nothing when the identifier is wrong", async () => {
    const onSaved = jest.fn();
    render(<PayoutDestinationForm onSaved={onSaved} />);
    // Ten digits, not eleven: a wallet number the route would refuse.
    fill({ identifier: "0123456789" });
    submit();

    const expected = destinationRefusal({
      type: "vodafone",
      holderName: "Zeyad Mohamed",
      label: "Vodafone",
      identifier: "0123456789",
      bankCode: null,
      bankTransactionType: null,
    });
    expect(expected).toBeTruthy();
    expect((await screen.findByRole("alert")).textContent).toBe(expected as string);
    expect(http.post).not.toHaveBeenCalled();
    expect(onSaved).not.toHaveBeenCalled();
  });

  it("states the hold in the days the platform is on, not in hours from a constant", async () => {
    // The seller's own sentence is the last place the unit change had to reach. It used to read
    // "120 hours" from DESTINATION_COOLING_MINUTES, whatever an admin had set: a screen telling a
    // seller one thing while the server held another. The figure now arrives with the list, in the
    // setting's unit, and this case fails if it goes back to a constant or back to hours.
    render(<PayoutDestinationForm holdDays={30} onSaved={jest.fn()} />);
    expect(screen.getByText(/cannot be paid for 30 days after/)).toBeTruthy();
    expect(screen.queryByText(/hours after it is added/)).toBeNull();
  });

  it("says one day in the singular, and falls back to the default when the payload has no figure", async () => {
    render(<PayoutDestinationForm holdDays={1} onSaved={jest.fn()} />);
    expect(screen.getByText(/cannot be paid for 1 day after/)).toBeTruthy();
    cleanup();
    render(<PayoutDestinationForm onSaved={jest.fn()} />);
    // No figure on the payload is the default the route would apply, never a guess on the client.
    expect(screen.getByText(/cannot be paid for 5 days after/)).toBeTruthy();
  });

  it("posts the destination and re-reads the list rather than rendering the response", async () => {
    const onSaved = jest.fn();
    render(<PayoutDestinationForm onSaved={onSaved} />);
    fill({ identifier: "01012345678" });
    submit();

    await waitFor(() => expect(http.post).toHaveBeenCalledTimes(1));
    expect(http.post).toHaveBeenCalledWith("/order/api/seller/payout-destinations", {
      type: "vodafone",
      holderName: "Zeyad Mohamed",
      label: "Vodafone",
      identifier: "01012345678",
      isDefault: false,
    });
    // The close condition the page's own note names: a successful save invalidates the list.
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  });

  it("reports the server's sentence by toast when the request is refused for a reason the client cannot see", async () => {
    // The toast, not the inline: the page's two mutations on this screen report a failed write the
    // same way, and this is the arm that has to survive the form being gone. The inline block is
    // kept for the pre-request refusal and for the declined prompt, which never become a write.
    http.post.mockRejectedValueOnce({ response: { status: 409, data: { message: "Another destination became the default first." } } });
    const onSaved = jest.fn();
    render(<PayoutDestinationForm onSaved={onSaved} />);
    fill({ identifier: "01012345678" });
    submit();

    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Another destination became the default first."));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(onSaved).not.toHaveBeenCalled();
  });

  it("says the password prompt was dismissed when the seller declines it, in the terms of a save", async () => {
    // The form used to say nothing here, which is indistinguishable from a Save button that
    // does nothing. The sentence names what the seller was doing - saving a destination - and
    // is asserted exactly, not by a matcher loose enough to accept the archive panel's wording:
    // a prefix matcher stays green with any sentence that starts the same way, which is how a
    // case stops pinning anything.
    declined.mockReturnValue(true);
    http.post.mockRejectedValueOnce({ response: { status: 403, data: { code: "REAUTH_REQUIRED" } } });
    const onSaved = jest.fn();
    render(<PayoutDestinationForm onSaved={onSaved} />);
    fill({ identifier: "01012345678" });
    submit();

    await waitFor(() =>
      expect((screen.getByRole("alert")).textContent).toBe(
        "Nothing was saved: the password prompt was dismissed. Save the destination again when you can enter the password.",
      ),
    );
    // The sentence tells the seller to save again, so the button it names has to be usable.
    // A stuck busy flag left the control disabled and reading "Saving…" under a sentence
    // inviting a second try - which no assertion here would have caught.
    // jest-dom's matchers are not loaded in this suite, so the property is read directly. The
    // lookup by name is half the assertion: a stuck flag leaves the button reading "Saving…".
    await waitFor(() => {
      const save = screen.getByRole("button", { name: /save destination/i }) as HTMLButtonElement;
      expect(save.disabled).toBe(false);
    });
    // One request, no retry loop behind a declined prompt, and nothing reported as saved.
    expect(http.post).toHaveBeenCalledTimes(1);
    expect(onSaved).not.toHaveBeenCalled();
    // And no toast: the prompt has just closed on this screen, and a toast saying it was dismissed
    // is the "page that is stuck" shape the page's own mutations guard against. The inline is the
    // only surface for this arm.
    expect(toast.error).not.toHaveBeenCalled();
  });

  // The defect this case exists for: the refusal is answered after the form is gone.
  //
  // The seller submits, the route refuses with a password prompt in front of it, and they navigate
  // away before answering. The catch used to run `setError` on a component that no longer exists,
  // so the sentence was written where nobody reads it - and the interceptor only speaks for 429 and
  // 5xx, so a 400 or a 409 reached nobody at all. The toast is the only surface left.
  //
  // The declined arm is deliberately not covered here: it keeps its inline sentence and does not
  // toast, so after an unmount it loses its sentence, and that is accepted - the seller dismissed
  // it themselves, no money moved, and they find out by coming back to no new destination. The
  // mounted declined case above is where that sentence is pinned.
  it("toasts the server's sentence when the refusal arrives after the form is unmounted", async () => {
    let fail: (reason: unknown) => void = () => {};
    http.post.mockReturnValueOnce(new Promise((_resolve, reject) => { fail = reject; }));
    const onSaved = jest.fn();
    const view = render(<PayoutDestinationForm onSaved={onSaved} />);
    fill({ identifier: "01012345678" });
    submit();
    // The request is in flight and the seller has left the page.
    view.unmount();
    await act(async () => { fail({ response: { status: 409, data: { message: "Another destination became the default first." } } }); });

    expect(toast.error).toHaveBeenCalledWith("Another destination became the default first.");
    expect(onSaved).not.toHaveBeenCalled();
  });
});

describe("what the form calls things", () => {
  it("names a rail the way the rest of the app names it, not by its enum", async () => {
    // The reviewer's finding one screen over: the picker said "Vodafone Cash" while the list
    // said "vodafone", because the row stores an enum. Both now come from the same table.
    const { destinationNameOf } = require("../../apps/seller-ui/src/app/(routes)/dashboard/withdrawals/page");
    expect(destinationNameOf("vodafone")).toBe("Vodafone Cash");
    // A second rail whose enum is two words joined, so the case is not one lucky string.
    expect(destinationNameOf("instant_bank")).toBe("Instant bank transfer");
    // And a type this build does not know still reads as words rather than as an empty option.
    expect(destinationNameOf("some_future_rail")).toBe("some future rail");
    expect(destinationNameOf(null)).toBe("Destination");
  });
});
