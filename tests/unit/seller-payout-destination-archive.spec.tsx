/**
 * @jest-environment jsdom
 */
// Archiving a destination from the row that names it.
//
// The route was there and nothing called it. What this pins is the two-step control: the
// confirmation names the destination, says the act cannot be undone and that no new withdrawal
// can use it, and points at the requests list for the ones already made - it does not promise
// that those still pay out, because on the never-checked arm they do not. The request goes to
// the id, and the page re-reads rather than rendering the response - the same rule the create
// form follows, because a row rendered from a 200 body is a row that can disagree with the next
// read.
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
import { destinationNameOf } from "../../apps/seller-ui/src/app/(routes)/dashboard/withdrawals/page";
import { RECORD_UNREADABLE_MESSAGE } from "@packages/error-handler/unreadable-record";

const http = axiosInstance as any;
const declined = reauthWasDeclined as any;

// The trigger's accessible name is "Archive " plus the rail it names, and the rail's name comes
// from the page's own table. The fixture and the selector are built from that one source rather
// than from a typed copy, so a reworded rail name does not red a case about the two-step control.
const RAIL = destinationNameOf("vodafone");
const LABEL = `${RAIL} · •••• 4750`;
const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const archiveTrigger = new RegExp(`^archive ${escapeRegExp(RAIL)} `, "i");
// The button that commits carries the rail without the mask, so it is a shorter name than the
// trigger's and an anchored pattern tells the two states apart.
const archiveCommit = new RegExp(`^archive ${escapeRegExp(RAIL)}$`, "i");

const setup = (onArchived = jest.fn(), leftBehind: "none" | "unpayable" | null = null) => {
  render(
    <PayoutDestinationArchive
      destinationId="dest-1"
      label={LABEL}
      railName={RAIL}
      leftBehind={leftBehind}
      onArchived={onArchived}
    />,
  );
  return onArchived;
};

beforeEach(() => {
  jest.clearAllMocks();
  declined.mockReturnValue(false);
  http.delete.mockResolvedValue({ status: 200, data: { success: true } });
});

afterEach(cleanup);

// The confirmation paragraph as one string, whitespace collapsed the way the DOM renders it.
const panelParagraph = () =>
  (screen.getByText(/^Archive .*\?/).textContent ?? "").replace(/\s+/g, " ").trim();

describe("archiving a payout destination", () => {
  it("asks first, and states the whole promise before anything is sent", () => {
    const onArchived = setup();

    fireEvent.click(screen.getByRole("button", { name: archiveTrigger }));

    // Nothing has been sent by asking.
    expect(http.delete).not.toHaveBeenCalled();
    // The whole paragraph, compared as one string with the label interpolated: the three clauses
    // are one promise and each of them is load-bearing - the destination is named, the act cannot
    // be undone, no new withdrawal can use it, and the requests already made are pointed at
    // instead of promised a payout. Fragment assertions let "This can't be undone, and" be deleted
    // with every case still green, which is the defect the clause was added to fix.
    expect(panelParagraph()).toBe(
      `Archive ${LABEL}? This can't be undone, and no new withdrawal can use it. ` +
        "Any request already made to it stays on your requests list, where you can see where it stands.",
    );
    expect(onArchived).not.toHaveBeenCalled();
  });

  it("archives by id and re-reads rather than rendering the response", async () => {
    const onArchived = setup();

    fireEvent.click(screen.getByRole("button", { name: archiveTrigger }));
    fireEvent.click(screen.getByRole("button", { name: archiveCommit }));

    await waitFor(() => expect(http.delete).toHaveBeenCalledWith("/order/api/seller/payout-destinations/dest-1"));
    await waitFor(() => expect(onArchived).toHaveBeenCalledTimes(1));
  });

  it("says the prompt was dismissed when the seller declines it, instead of leaving the button looking dead", async () => {
    // The panel stays open on a declined prompt, and the button it was already showing stays
    // there - which is right, because nothing was archived. What was missing is why: cold, an
    // unchanged panel reads as a control that does nothing rather than as the seller's own
    // decline, and the archive they meant to make never happens.
    declined.mockReturnValue(true);
    http.delete.mockRejectedValueOnce({ response: { status: 403, data: { code: "REAUTH_REQUIRED" } } });
    const onArchived = setup();

    fireEvent.click(screen.getByRole("button", { name: archiveTrigger }));
    fireEvent.click(screen.getByRole("button", { name: archiveCommit }));

    // The exact sentence, not a prefix of it: a matcher loose enough to accept the retired
    // wording - "dismissed, so the request was not sent" - would stay green with the false
    // clause back, which is the one thing this case exists to stop.
    await waitFor(() =>
      expect(
        screen.getByText(
          "Nothing was archived: the password prompt was dismissed. Archive it again when you can enter the password.",
        ),
      ).toBeTruthy(),
    );
    // One request, no retry loop: a declined prompt is an answer, and the control must not go on
    // asking behind it. The case this replaced asserted the count, so the replacement keeps it.
    expect(http.delete).toHaveBeenCalledTimes(1);
    expect(onArchived).not.toHaveBeenCalled();
    // And the control is still there to try again, not replaced by the message: the panel stays
    // open with its own button, which is the one a seller presses again.
    expect(screen.getByRole("button", { name: archiveCommit })).toBeTruthy();
  });

  it("shows the route's sentence when an unfinished withdrawal freezes the row", async () => {
    http.delete.mockRejectedValueOnce({
      response: { status: 409, data: { message: "This destination has a withdrawal that has not finished." } },
    });
    const onArchived = setup();

    fireEvent.click(screen.getByRole("button", { name: archiveTrigger }));
    fireEvent.click(screen.getByRole("button", { name: archiveCommit }));

    expect((await screen.findByRole("alert")).textContent).toBe(
      "This destination has a withdrawal that has not finished.",
    );
    expect(onArchived).not.toHaveBeenCalled();
  });

  it("lets the seller change their mind without a request", () => {
    const onArchived = setup();

    fireEvent.click(screen.getByRole("button", { name: archiveTrigger }));
    fireEvent.click(screen.getByRole("button", { name: /keep it/i }));

    expect(http.delete).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: archiveTrigger })).toBeTruthy();
    expect(onArchived).not.toHaveBeenCalled();
  });

  // The last destination is the one shape where archiving leaves the seller with nowhere for
  // their money to go, and it is the fact the confirmation must carry. It is its own line under
  // the three sentences, in these words: the reason is in the sentence - the fact first, then
  // what follows from it - so it is asserted whole rather than by fragment.
  it("says what is left afterwards when this is the last destination, on its own line", () => {
    setup(jest.fn(), "none");

    fireEvent.click(screen.getByRole("button", { name: archiveTrigger }));

    const last = screen.getByText(
      "You have no other payout destination, so after this none can receive your money until you add one.",
    );
    expect(last).toBeTruthy();
    // Its own paragraph, not a fourth sentence appended to the confirmation: the paragraph above
    // is one promise about this row, and this is a different fact about what is left.
    expect(panelParagraph()).not.toContain("no other payout destination");
    expect(last.textContent).not.toContain("Archive");
  });

  // The third form, and the reason the prop is not a boolean: another destination is saved and the
  // picker still lists it, it just cannot receive money yet. One sentence for both shapes told a
  // seller with a saved Payoneer account that they had no other destination, and sent them to add
  // one instead of using the one in front of them. The remedy clause is neutral on purpose: the
  // shape covers a rail waiting on its account and a rail inside its cooling window, and the
  // specific fix for each is in the amber line above the picker.
  it("points at the destination they have when none of the others can be paid yet", () => {
    setup(jest.fn(), "unpayable");

    fireEvent.click(screen.getByRole("button", { name: archiveTrigger }));

    const unpayable = screen.getByText(
      "You have no other payout destination that can receive money yet, so after this none can until that one is ready to use.",
    );
    expect(unpayable).toBeTruthy();
    // The two forms are different sentences, and the one about having none is not on screen.
    expect(
      screen.queryByText(
        "You have no other payout destination, so after this none can receive your money until you add one.",
      ),
    ).toBeNull();
    // Still its own line, under the confirmation rather than inside it.
    expect(panelParagraph()).not.toContain("no other payout destination");
  });

  // The other half of that switch, and the one a seller with two rails reads: the sentence is
  // about the last one, so on any other row it would be false.
  it("says nothing about it while another destination can still receive money", () => {
    setup(jest.fn(), null);

    fireEvent.click(screen.getByRole("button", { name: archiveTrigger }));

    expect(screen.queryByText(/no other payout destination/)).toBeNull();
    // And the confirmation itself is unchanged by the switch.
    expect(panelParagraph()).toBe(
      `Archive ${LABEL}? This can't be undone, and no new withdrawal can use it. ` +
        "Any request already made to it stays on your requests list, where you can see where it stands.",
    );
  });

  // Archiving is one-way and there is no unarchive route, so a seller who dismisses the panel
  // while the request is in flight is told they kept a destination that is already gone. The
  // control that says "Keep it" is dead for as long as the write is out.
  it("cannot be dismissed while the archive is being sent", async () => {
    let land: (value: unknown) => void = () => {};
    http.delete.mockReturnValueOnce(new Promise((resolve) => {
      land = resolve;
    }));
    const onArchived = setup();

    fireEvent.click(screen.getByRole("button", { name: archiveTrigger }));
    fireEvent.click(screen.getByRole("button", { name: archiveCommit }));

    const keep = screen.getByRole("button", { name: /keep it/i }) as HTMLButtonElement;
    expect(keep.disabled).toBe(true);
    fireEvent.click(keep);
    // Still open, and still saying it is sending: the panel did not close on the click.
    expect(screen.getByRole("button", { name: /archiving/i })).toBeTruthy();

    land({ status: 200, data: { success: true } });
    await waitFor(() => expect(onArchived).toHaveBeenCalledTimes(1));
    // And once it has landed the panel is gone, so there is no state left to dismiss into.
    expect(screen.queryByRole("button", { name: /keep it/i })).toBeNull();
  });
});

// Row: DEAD_END_CODES drift. The catch used to read `caught?.response?.data?.message ?? "This
// destination could not be archived."`, so a dead end that arrived without words printed a line that
// says nothing about a retry. The control now shares the reading the rest of the app uses, and these
// two cases are the wiring the source scan cannot see: one drives the dead end, the other the route's
// own sentence.
const mount = () =>
  render(
    <PayoutDestinationArchive
      destinationId="dest-1"
      label="Vodafone Cash · •••• 4750"
      railName="Vodafone Cash"
      leftBehind="unpayable"
      onArchived={jest.fn()}
    />,
  );

it("prints the package's sentence when the archive is refused as a dead end with no words", async () => {
  http.delete.mockRejectedValue({ response: { status: 409, data: { code: "RECORD_UNREADABLE" } } });
  mount();

  fireEvent.click(screen.getByRole("button", { name: /Archive Vodafone Cash · •••• 4750/ }));
  fireEvent.click(screen.getByRole("button", { name: /^Archive Vodafone Cash$/ }));

  await waitFor(() => expect(screen.getByText(new RegExp(RECORD_UNREADABLE_MESSAGE.slice(0, 40)))).toBeTruthy());
  // And not the fallback: the assertion above would pass on a body that carried the sentence itself,
  // so the control's own line has to be absent.
  expect(screen.queryByText("This destination could not be archived.")).toBeNull();
});

it("still shows the route's own refusal when it wrote one", async () => {
  http.delete.mockRejectedValue({
    response: { status: 409, data: { message: "This destination has a withdrawal still on its way." } },
  });
  mount();

  fireEvent.click(screen.getByRole("button", { name: /Archive Vodafone Cash · •••• 4750/ }));
  fireEvent.click(screen.getByRole("button", { name: /^Archive Vodafone Cash$/ }));

  await waitFor(() =>
    expect(screen.getByText("This destination has a withdrawal still on its way.")).toBeTruthy(),
  );
});
