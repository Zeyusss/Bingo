/**
 * @jest-environment jsdom
 */
// The way through the withdrawal gate, which did not exist.
//
// requireRecentReauth refuses a withdrawal, a destination change and a cancellation with
// 403 REAUTH_REQUIRED until this session has proved the password, and nothing in seller-ui
// reacted to that code: the seller read a red sentence and had no way to answer it. The
// server half was already there (POST /re-auth-seller); what is tested here is the client
// half - one prompt for every refusal, the password posted and not kept, the request
// replayed exactly once, and a second refusal surfacing instead of prompting again.
import { render, screen, cleanup, fireEvent, waitFor, act } from "@testing-library/react";

const postMock = jest.fn();
jest.mock("axios", () => ({
  __esModule: true,
  default: { post: (...args: any[]) => postMock(...args) },
}));

import ReauthPrompt, {
  REAUTH_ENDPOINT,
  REAUTH_UNLOCK_BY_SCOPE,
} from "../../apps/seller-ui/src/shared/components/ReauthPrompt";
import {
  claimReauthReplay,
  isReauthRequired,
  reauthReasonOf,
  reauthPromptIsOpen,
  reauthScopeOf,
  requestReauth,
  settleReauth,
  subscribeReauthPrompt,
} from "../../apps/seller-ui/src/utils/reauth-prompt";

const SERVER_URL = "http://localhost:8080";

const refusal = (
  message = "Confirm your password before changing where your money is sent.",
  scope: string | null = "payout_destination",
) => ({
  response: { status: 403, data: { message, code: "REAUTH_REQUIRED", scope } },
});

beforeEach(() => {
  jest.clearAllMocks();
  process.env.NEXT_PUBLIC_SERVER_URL = SERVER_URL;
  // Every case starts from a settled prompt, whatever the one before left open.
  settleReauth(false);
});

afterEach(() => {
  cleanup();
});

it("recognises the money routes' refusal and nothing else", () => {
  expect(isReauthRequired(refusal())).toBe(true);
  // A CSRF 403 is recoverable and handled by its own retry; a role 403 and a 401 are not
  // this prompt's business, and opening it for them would ask for a password that does not
  // fix anything.
  expect(isReauthRequired({ response: { status: 403, data: { code: "CSRF_TOKEN_MISSING" } } })).toBe(false);
  expect(isReauthRequired({ response: { status: 403, data: {} } })).toBe(false);
  expect(isReauthRequired({ response: { status: 401, data: { code: "REAUTH_REQUIRED" } } })).toBe(false);
  expect(reauthReasonOf(refusal("Confirm your password."))).toBe("Confirm your password.");
  expect(reauthReasonOf({ response: { status: 403, data: {} } })).toBeNull();
});

it("replays a refused request exactly once, and lets a second refusal surface", () => {
  const request: any = { url: "/withdrawals/api/seller/withdrawals", method: "post" };
  expect(claimReauthReplay(refusal(), request)).toBe(true);
  // The same request refused again after the password was confirmed: the caller sees it.
  expect(claimReauthReplay(refusal(), request)).toBe(false);
  // A different refusal never claims a replay at all.
  expect(claimReauthReplay({ response: { status: 401, data: {} } }, { url: "/x" })).toBe(false);
});

it("asks once, however many requests are refused at the same moment", async () => {
  const opens: boolean[] = [];
  const unsubscribe = subscribeReauthPrompt((state) => {
    if (state.open) opens.push(true);
  });

  const first = requestReauth("Confirm your password before changing where your money is sent.");
  const second = requestReauth("Confirm your password before changing where your money is sent.");
  expect(opens).toHaveLength(1);
  expect(reauthPromptIsOpen()).toBe(true);

  settleReauth(true);
  expect(await first).toBe(true);
  expect(await second).toBe(true);
  expect(reauthPromptIsOpen()).toBe(false);
  unsubscribe();
});

it("says what confirming unlocks and for how long, then posts the password", async () => {
  postMock.mockResolvedValueOnce({ data: { message: "Confirmed." } });
  render(<ReauthPrompt />);

  let answer = Promise.resolve(false);
  await act(async () => {
    answer = requestReauth(reauthReasonOf(refusal()), reauthScopeOf(refusal()));
  });

  const dialog = await screen.findByRole("dialog");
  expect(dialog.textContent).toContain(REAUTH_UNLOCK_BY_SCOPE.payout_destination);
  expect(REAUTH_UNLOCK_BY_SCOPE.payout_destination).toContain("15 minutes");
  expect(reauthScopeOf(refusal())).toBe("payout_destination");
  // The route's own sentence, not a rewritten one.
  expect(dialog.textContent).toContain("Confirm your password before changing where your money is sent.");

  fireEvent.change(screen.getByLabelText("Your current password"), {
    target: { value: "correct horse battery staple" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Confirm" }));

  await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
  expect(postMock.mock.calls[0][0]).toBe(`${SERVER_URL}${REAUTH_ENDPOINT}`);
  // The class the refusal named travels back with the password, so the marker is written for
  // that action and no other.
  expect(postMock.mock.calls[0][1]).toEqual({
    password: "correct horse battery staple",
    scope: "payout_destination",
  });
  expect(postMock.mock.calls[0][2].withCredentials).toBe(true);

  expect(await answer).toBe(true);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

it("keeps no password after a wrong one, and says what the server said", async () => {
  postMock.mockRejectedValueOnce({
    response: { status: 401, data: { message: "That password is not correct.", code: "REAUTH_FAILED" } },
  });
  render(<ReauthPrompt />);

  let answer = Promise.resolve(false);
  await act(async () => {
    answer = requestReauth(null);
  });
  const field = (await screen.findByLabelText("Your current password")) as HTMLInputElement;
  fireEvent.change(field, { target: { value: "wrong-password" } });
  fireEvent.click(screen.getByRole("button", { name: "Confirm" }));

  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toBe("That password is not correct.");
  // The prompt stays open to try again, and the field is empty: the password is not kept
  // in state for the retry.
  expect(screen.getByRole("dialog")).toBeTruthy();
  expect((screen.getByLabelText("Your current password") as HTMLInputElement).value).toBe("");

  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(await answer).toBe(false);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
});

it("answers no when the seller cancels, so the refusal reaches the screen", async () => {
  render(<ReauthPrompt />);

  let answer = Promise.resolve(false);
  await act(async () => {
    answer = requestReauth(null);
  });
  await screen.findByRole("dialog");
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

  expect(await answer).toBe(false);
  expect(postMock).not.toHaveBeenCalled();
});
