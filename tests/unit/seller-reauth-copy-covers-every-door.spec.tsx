/**
 * @jest-environment jsdom
 */
// The prompt tells the seller everything one confirmation unlocks, not just the door they hit.
//
// One marker covers six seller doors (packages/middleware/requireRecentReauth.ts): the four
// that move where the money goes - add a payout destination, edit one, request a withdrawal,
// cancel one - and the two order steps that move it, marking an order delivered and closing
// one as never collected. The prompt's paragraph used to list the first group and close with
// "Nothing else changes", so a seller stopped on the delivery step read, in the same dialog,
// that nothing but a payout destination had changed; the COD write-off was not named anywhere
// in the prompt at all.
//
// What the paragraph says now is the shape, and the route's own sentence (above it) names the
// specific action - which is why the delivery door must not see the delivery named twice.
import { render, screen, cleanup, act } from "@testing-library/react";

jest.mock("axios", () => ({
  __esModule: true,
  default: { post: jest.fn() },
}));

import ReauthPrompt, {
  REAUTH_UNLOCK_SENTENCE,
} from "../../apps/seller-ui/src/shared/components/ReauthPrompt";
import {
  requestReauth,
  settleReauth,
} from "../../apps/seller-ui/src/utils/reauth-prompt";

const DELIVERY = "Confirm your password before marking an order delivered: the delivery is what releases this shop's money.";
const WRITE_OFF = "Confirm your password before closing an order as never collected: that writes off the money this shop is owed for it.";
const PAYOUT = "Confirm your password before changing where your money is sent.";

const open = async (reason: string | null) => {
  render(<ReauthPrompt />);
  await act(async () => {
    requestReauth(reason);
  });
  return screen.findByRole("dialog");
};

beforeEach(() => {
  jest.clearAllMocks();
  process.env.NEXT_PUBLIC_SERVER_URL = "http://localhost:8080";
  settleReauth(false);
});

afterEach(() => {
  cleanup();
});

it("names both groups the marker covers and claims nothing narrower", () => {
  // The window, which the dialog has to state or the prompt is one people click through.
  expect(REAUTH_UNLOCK_SENTENCE).toContain("15 minutes");
  // Group one: where the money goes.
  expect(REAUTH_UNLOCK_SENTENCE).toContain("where this shop's money is sent");
  // Both order steps, named, because both are gated by the same marker.
  expect(REAUTH_UNLOCK_SENTENCE).toContain("marking an order delivered");
  expect(REAUTH_UNLOCK_SENTENCE).toContain("closing one as never collected");
  // And the three payout actions, so a seller stopped on an order step can see what else the
  // confirmation they are about to give covers.
  expect(REAUTH_UNLOCK_SENTENCE).toContain("payout destination");
  expect(REAUTH_UNLOCK_SENTENCE).toContain("withdrawal");
  expect(REAUTH_UNLOCK_SENTENCE).toContain("cancelling one");
  // All three of the payout doors' actions: removing a destination is a route of its own
  // (DELETE /seller/payout-destinations/:id), and a sentence that names two of the three leaves
  // a seller stopped there reading about an action they did not take.
  expect(REAUTH_UNLOCK_SENTENCE).toContain("adding, changing or removing a payout destination");
  // And the claim that made the old sentence false over those two doors.
  expect(REAUTH_UNLOCK_SENTENCE).not.toContain("Nothing else changes");
  expect(REAUTH_UNLOCK_SENTENCE).not.toContain("It unlocks the places your money can be sent");
});

it("tells a seller stopped on the delivery step what else the confirmation unlocks", async () => {
  const dialog = await open(DELIVERY);
  // The route's sentence, unchanged, as the first line.
  expect(dialog.textContent).toContain(DELIVERY);
  // The other group, which the old paragraph denied in the same breath.
  expect(dialog.textContent).not.toContain("Nothing else changes");
  expect(dialog.textContent).toContain("where this shop's money is sent");
  // The ask is named once: the route's sentence appears in the dialog a single time, and the
  // paragraph's list is coverage rather than a second ask.
  expect(dialog.textContent.split(DELIVERY)).toHaveLength(2);
  expect(dialog.textContent).toContain("The line above names the one you were asked for.");
});

it("tells a seller stopped on a payout door about the order steps", async () => {
  const dialog = await open(PAYOUT);
  expect(dialog.textContent).toContain(PAYOUT);
  expect(dialog.textContent).toContain("marking an order delivered");
  expect(dialog.textContent).toContain("closing one as never collected");
});

it("tells a seller stopped on the write-off door about the payout group", async () => {
  const dialog = await open(WRITE_OFF);
  expect(dialog.textContent).toContain(WRITE_OFF);
  expect(dialog.textContent).toContain("where this shop's money is sent");
});

it("does not name a payout action, or point at a line that named none, when the refusal arrived with no sentence", async () => {
  // A 403 REAUTH_REQUIRED without a body: the guard always sends its own words, so this is the
  // defensive path, and it must not put a money-destination claim on a door it cannot see.
  const dialog = await open(null);
  expect(dialog.textContent).not.toContain("changing where your money is sent");
  // The fallback line is the neutral one, not the payout sentence it used to be.
  expect(dialog.textContent).toContain("Confirm your password to continue.");
  // And the paragraph does not point at a line that named no action: "the line above names the
  // one you were asked for" is false here, which is the whole reason the clause is conditional.
  expect(dialog.textContent).not.toContain("The line above names the one you were asked for.");
  // The paragraph itself is still the whole of it, because it is the only thing this dialog can
  // truthfully say about what a confirmation covers.
  expect(dialog.textContent).toContain(REAUTH_UNLOCK_SENTENCE);
});
