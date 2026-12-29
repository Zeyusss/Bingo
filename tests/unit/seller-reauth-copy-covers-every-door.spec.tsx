/**
 * @jest-environment jsdom
 */
// The prompt tells the seller what they are confirming, for the class they were stopped on.
//
// Six seller doors ask for the password and there are two classes among them: where the money
// goes (four doors) and the order steps that release or write off it (two). The prompt's
// paragraph used to list the payout actions and close with "Nothing else changes", so a seller
// stopped on the delivery step read, in the same dialog, that nothing but a payout destination
// had changed. Now the class travels in the 403, the paragraph for that class is the one shown,
// and each paragraph says where its class ends.
//
// The case that matters is not that a string changed: it is that the delivery door tells the
// seller the delivery is what they are confirming, and the payout door tells them nothing about
// deliveries. A case that would pass with both doors showing the same paragraph is not that case,
// which is why the two paragraphs are also compared to each other.
import { render, screen, cleanup, act, fireEvent, waitFor } from "@testing-library/react";

const postMock = jest.fn();
jest.mock("axios", () => ({
  __esModule: true,
  default: { post: (...args: any[]) => postMock(...args) },
}));

import ReauthPrompt, {
  REAUTH_UNLOCK_BY_SCOPE,
  REAUTH_UNLOCK_SENTENCE,
} from "../../apps/seller-ui/src/shared/components/ReauthPrompt";
import {
  requestReauth,
  settleReauth,
} from "../../apps/seller-ui/src/utils/reauth-prompt";

const DELIVERY =
  "Confirm your password before marking an order delivered: the delivery is what releases this shop's money.";
const WRITE_OFF =
  "Confirm your password before closing an order as never collected: that writes off the money this shop is owed for it.";
const PAYOUT = "Confirm your password before changing where your money is sent.";

const open = async (reason: string | null, scope: string | null) => {
  render(<ReauthPrompt />);
  await act(async () => {
    requestReauth(reason, scope);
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

it("has a different paragraph for each class, and neither is the other's", () => {
  const payout = REAUTH_UNLOCK_BY_SCOPE.payout_destination;
  const order = REAUTH_UNLOCK_BY_SCOPE.order_money;

  expect(payout).not.toEqual(order);
  // Both state the window the guard enforces.
  expect(payout).toContain("15 minutes");
  expect(order).toContain("15 minutes");
  // Each names its own class and leaves the other one out entirely, which is what the class
  // buys: a scoped sentence does not have to describe what it does not unlock.
  expect(payout).toContain("where this shop's money is sent");
  expect(payout).toContain("adding, changing or removing a payout destination");
  expect(payout).not.toContain("delivered");
  expect(order).toContain("order steps that release or write off this money");
  expect(order).not.toContain("payout destination");
  expect(order).not.toContain("where this shop's money is sent");
});

it("tells a seller stopped on the delivery step that the delivery is what they are confirming", async () => {
  const dialog = await open(DELIVERY, "order_money");

  // The route's own sentence, which names the action.
  expect(dialog.textContent).toContain(DELIVERY);
  // The paragraph for that class, which says what else it does not open.
  expect(dialog.textContent).toContain(REAUTH_UNLOCK_BY_SCOPE.order_money);
  // And nothing about the class it did not unlock.
  expect(dialog.textContent).not.toContain("payout destination");
  expect(dialog.textContent).not.toContain("where this shop's money is sent");
  expect(dialog.textContent).not.toContain(REAUTH_UNLOCK_BY_SCOPE.payout_destination);
  // The clause that points at the route's sentence, which is there to point at.
  expect(dialog.textContent).toContain("The line above names the one you were asked for.");
});

it("tells a seller stopped on the write-off step the same, because it is the same class", async () => {
  const dialog = await open(WRITE_OFF, "order_money");

  expect(dialog.textContent).toContain(WRITE_OFF);
  expect(dialog.textContent).toContain(REAUTH_UNLOCK_BY_SCOPE.order_money);
  expect(dialog.textContent).not.toContain("payout destination");
});

it("tells a seller stopped on a payout door about payouts, and nothing about deliveries", async () => {
  const dialog = await open(PAYOUT, "payout_destination");

  expect(dialog.textContent).toContain(PAYOUT);
  expect(dialog.textContent).toContain(REAUTH_UNLOCK_BY_SCOPE.payout_destination);
  expect(dialog.textContent).not.toContain("marking an order delivered");
  expect(dialog.textContent).not.toContain("never collected");
  expect(dialog.textContent).not.toContain(REAUTH_UNLOCK_BY_SCOPE.order_money);
});

it("says the whole of it when the refusal named no class, rather than half of it", async () => {
  // The defensive path: a 403 without a class. The paragraph that is true whichever class it
  // turns out to be, which is the only thing a fallback may be.
  const dialog = await open(null, null);

  expect(dialog.textContent).toContain(REAUTH_UNLOCK_SENTENCE);
  expect(REAUTH_UNLOCK_SENTENCE).toContain("where this shop's money is sent");
  expect(REAUTH_UNLOCK_SENTENCE).toContain("marking an order delivered");
  expect(dialog.textContent).toContain("Confirm your password to continue.");
  // And it does not point at a line that named no action: the clause is rendered only when the
  // route's own sentence is there, which is the whole reason it is separate from the paragraph.
  expect(dialog.textContent).not.toContain("The line above names the one you were asked for.");
});

it("posts the class it was given, so the marker is written for that action", async () => {
  postMock.mockResolvedValueOnce({ data: { message: "Confirmed." } });
  const dialog = await open(DELIVERY, "order_money");
  expect(dialog).toBeTruthy();

  fireEvent.change(screen.getByLabelText("Your current password"), {
    target: { value: "correct horse battery staple" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Confirm" }));

  await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
  expect(postMock.mock.calls[0][1]).toEqual({
    password: "correct horse battery staple",
    scope: "order_money",
  });
});
