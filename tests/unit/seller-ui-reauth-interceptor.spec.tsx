/**
 * @jest-environment jsdom
 */
// The join between the refusal and the prompt - the thing that was missing.
//
// The prompt component and the reauth module were each covered, and deleting the whole
// branch from the axios interceptor left every case green: the one place that decides
// whether a refused money write ever reaches the prompt, and whether it is replayed once
// and only once, was unasserted. That branch is the feature.
//
// This spec drives the interceptor itself. axios is replaced with an instance whose
// interceptors are captured rather than registered, so the response error handler can be
// called with exactly the 403 the money routes answer.
const mockHandlers: { response: Array<{ ok?: any; err?: any }>; request: Array<{ ok?: any; err?: any }> } = {
  response: [],
  request: [],
};
const mockInstanceCall = jest.fn(async (config: any) => ({ data: { replayed: true }, config }));
const mockInstance: any = Object.assign(mockInstanceCall, {
  interceptors: {
    request: { use: (ok: any, err: any) => mockHandlers.request.push({ ok, err }) },
    response: { use: (ok: any, err: any) => mockHandlers.response.push({ ok, err }) },
  },
  defaults: {},
});

jest.mock("axios", () => ({
  __esModule: true,
  default: { create: () => mockInstance, post: jest.fn() },
}));
jest.mock("apps/seller-ui/src/utils/requestManager", () => ({
  requestManager: { enqueue: jest.fn(), clear: jest.fn(), getStatus: jest.fn() },
}));
jest.mock("apps/seller-ui/src/utils/session-recovery", () => ({
  setSessionRecoveryNotice: jest.fn(),
  clearSessionRecoveryNotice: jest.fn(),
}));
jest.mock("@packages/utils/http/refresh-outcome", () => ({
  refreshWasRefused: () => false,
  refreshRecoveryMessage: () => null,
}));

import "apps/seller-ui/src/utils/axiosInstance";
import { reauthWasDeclined, settleReauth, subscribeReauthPrompt } from "apps/seller-ui/src/utils/reauth-prompt";

const responseError = () => {
  const entry = mockHandlers.response[0];
  expect(entry?.err).toBeTruthy();
  return entry.err;
};

const refusalFor = (config: any) => ({
  config,
  response: {
    status: 403,
    data: { code: "REAUTH_REQUIRED", message: "Confirm your password before changing where your money is sent." },
  },
});

beforeEach(() => {
  jest.clearAllMocks();
  settleReauth(false);
});

it("opens one prompt for a refused money write and replays that request once", async () => {
  const config: any = { url: "/withdrawals/api/seller/withdrawals", method: "post", headers: {} };
  let prompts = 0;
  const unsubscribe = subscribeReauthPrompt((state) => {
    if (state.open) prompts += 1;
  });

  const pending = responseError()(refusalFor(config));
  // Held so a tree without the interceptor branch fails on the assertions below rather
  // than on an unhandled rejection.
  pending.catch(() => {});
  // The prompt is open and nothing has been replayed yet: the replay waits for the answer.
  expect(prompts).toBe(1);
  expect(mockInstanceCall).not.toHaveBeenCalled();

  settleReauth(true);
  const replayed: any = await pending;
  expect(replayed.data.replayed).toBe(true);
  expect(mockInstanceCall).toHaveBeenCalledTimes(1);
  expect(mockInstanceCall.mock.calls[0][0]).toBe(config);
  unsubscribe();
});

it("lets a second refusal on the same request reach the caller instead of prompting again", async () => {
  const config: any = { url: "/withdrawals/api/seller/withdrawals", method: "post", headers: {} };
  let prompts = 0;
  const unsubscribe = subscribeReauthPrompt((state) => {
    if (state.open) prompts += 1;
  });

  const first = responseError()(refusalFor(config));
  settleReauth(true);
  await first;
  expect(mockInstanceCall).toHaveBeenCalledTimes(1);

  // The same request, refused again after a successful confirmation: a real refusal, and
  // the flag the first pass set is what keeps this from opening a second prompt.
  await expect(responseError()(refusalFor(config))).rejects.toMatchObject({
    response: { status: 403, data: { code: "REAUTH_REQUIRED" } },
  });
  expect(prompts).toBe(1);
  expect(mockInstanceCall).toHaveBeenCalledTimes(1);
  unsubscribe();
});

it("does not open the prompt when the seller declines", async () => {
  const config: any = { url: "/withdrawals/api/seller/withdrawals", method: "post", headers: {} };
  const pending = responseError()(refusalFor(config));
  pending.catch(() => {});
  settleReauth(false);

  await expect(pending).rejects.toMatchObject({ response: { status: 403 } });
  expect(mockInstanceCall).not.toHaveBeenCalled();
});

it("does not open a second prompt when another refusal arrives while the first is still open", async () => {
  const config: any = { url: "/withdrawals/api/seller/withdrawals", method: "post", headers: {} };
  let prompts = 0;
  const unsubscribe = subscribeReauthPrompt((state) => {
    if (state.open) prompts += 1;
  });

  const first = responseError()(refusalFor(config));
  const second = responseError()(refusalFor(config));
  first.catch(() => {});
  second.catch(() => {});

  // The claim is taken before the prompt opens, so the request that is already waiting on
  // an answer cannot be claimed twice. Set the flag after the await instead and this
  // second call sees nothing claimed and asks the seller for the password again.
  expect(prompts).toBe(1);

  settleReauth(true);
  const [a, b] = await Promise.allSettled([first, second]);
  expect(a.status).toBe("fulfilled");
  expect(b.status).toBe("rejected");
  expect(mockInstanceCall).toHaveBeenCalledTimes(1);
  unsubscribe();
});

// The seller cancels the prompt. The refusal has been answered, so the page that made the
// call must not report it: the withdrawals page put the route's own sentence in a toast
// beside the prompt it had just dismissed, and a seller reads that as a page that is stuck.
it("marks a refusal the seller declined, so the page can stay quiet about it", async () => {
  const config: any = { url: "/withdrawals/api/seller/withdrawals", method: "post", headers: {} };
  const pending = responseError()(refusalFor(config));
  pending.catch(() => {});
  settleReauth(false);

  const rejected: any = await pending.catch((e: any) => e);
  expect(reauthWasDeclined(rejected)).toBe(true);
  expect(mockInstanceCall).not.toHaveBeenCalled();
});

it("does not mark a refusal the seller never saw, or one that survived a confirmation", async () => {
  // Never prompted: a second 403 on the same request after a confirmation is a real
  // refusal, and the page is the only thing that can tell the seller about it.
  const config: any = { url: "/withdrawals/api/seller/withdrawals", method: "post", headers: {} };
  const first = responseError()(refusalFor(config));
  settleReauth(true);
  await first;

  const second: any = await responseError()(refusalFor(config)).catch((e: any) => e);
  expect(reauthWasDeclined(second)).toBe(false);
});
