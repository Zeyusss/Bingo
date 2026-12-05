// The gateway bounds a stalled request now, so a buyer can meet two states this
// client has to get right: a request that is still running after nine seconds
// (which used to be a frozen screen with no word on it), and a 504 that says the
// service never answered. On a POST that 504 means the work may have completed
// and only the answer was lost, so the client shows the gateway's own sentence
// and must not fire a second attempt.
jest.mock("react-hot-toast", () => ({
  toast: { error: jest.fn(), loading: jest.fn(), dismiss: jest.fn() },
}));
jest.mock("../../apps/user-ui/src/utils/redirect", () => ({
  runRedirectToLogin: jest.fn(),
}));
jest.mock("../../apps/user-ui/src/store", () => ({
  useStore: { getState: () => ({ clearSessionData: jest.fn() }) },
}));

import { toast } from "react-hot-toast";
import instance from "../../apps/user-ui/src/utils/axiosInstance";

const timeoutBody = {
  status: "error",
  code: "upstream_timeout",
  message:
    "The server took too long to answer. This request may still be completing, so check before trying again.",
};

const answerWith = (adapter: any) => {
  (instance.defaults as any).adapter = adapter;
};

beforeAll(() => {
  (global as any).window = { location: { pathname: "/login" } };
});

beforeEach(() => {
  jest.clearAllMocks();
});

afterEach(() => {
  jest.useRealTimers();
});

it("shows the gateway's sentence for a timed-out POST and does not try again", async () => {
  let calls = 0;
  answerWith(async (config: any) => {
    calls += 1;
    const error: any = new Error("timeout");
    // A real axios error carries the request's own config, which is where the
    // still-working timer lives.
    error.config = { ...config, url: "/order/api/confirm-cash-on-delivery", method: "post" };
    error.response = { status: 504, data: timeoutBody, headers: {} };
    throw error;
  });

  await expect(instance.post("/order/api/confirm-cash-on-delivery", { sessionId: "s1" })).rejects.toBeTruthy();

  // One attempt. A retry here could place a second order for one click.
  expect(calls).toBe(1);
  expect(toast.error).toHaveBeenCalledWith(
    timeoutBody.message,
    expect.objectContaining({ id: "gateway-timeout-toast" }),
  );
});

it("says a request is still working after nine seconds, then stops saying it", async () => {
  jest.useFakeTimers();
  let release: () => void = () => {};
  answerWith(
    (config: any) =>
      new Promise((resolve) => {
        // The real adapter resolves with the request's own config, and that is
        // what the interceptor clears the timer from.
        release = () => resolve({ data: { ok: true }, status: 200, headers: {}, config });
      }),
  );

  const pending = instance.get("/product/api/get-products");
  // Let the interceptor chain run: the timer is armed there, on a microtask.
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  jest.advanceTimersByTime(8_000);
  expect(toast.loading).not.toHaveBeenCalled();

  jest.advanceTimersByTime(1_500);
  expect(toast.loading).toHaveBeenCalledWith("Still working on that…", expect.objectContaining({ id: "still-working-toast" }));

  release();
  await pending;
  expect(toast.dismiss).toHaveBeenCalledWith("still-working-toast");
});
