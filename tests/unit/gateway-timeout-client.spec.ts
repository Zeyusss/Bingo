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

// A background re-check is not something the buyer did. When it is rate limited
// the shared sentence - "The server is busy, so this was not sent" - is wrong on
// both counts: nothing of theirs was being sent, and nothing was lost. The
// request carries `quiet` and the client says nothing at all.
describe("a quiet request says nothing when it fails", () => {
  const rateLimited = () => async (config: any) => {
    const error: any = new Error("429");
    error.config = { ...config, method: "put", url: "/order/api/verify-coupon" };
    error.response = { status: 429, data: { message: "Too many requests" }, headers: {} };
    throw error;
  };

  it("fires no toast for a rate-limited re-check the buyer did not make", async () => {
    answerWith(rateLimited());
    await expect(
      instance.put("/order/api/verify-coupon", { couponCode: "SAVE10" }, { quiet: true } as any),
    ).rejects.toBeTruthy();
    expect(toast.error).not.toHaveBeenCalled();
    expect(toast.loading).not.toHaveBeenCalled();
  });

  it("still tells the buyer when a request they made is refused", async () => {
    answerWith(rateLimited());
    await expect(
      instance.put("/order/api/verify-coupon", { couponCode: "SAVE10" }),
    ).rejects.toBeTruthy();
    expect(toast.error).toHaveBeenCalledWith(
      "The server refused it; try again in a moment.",
      expect.objectContaining({ id: "rate-limit-toast" }),
    );
  });

  it("does not show the gateway's sentence for a quiet request that timed out", async () => {
    answerWith(async (config: any) => {
      const error: any = new Error("timeout");
      error.config = { ...config, url: "/order/api/verify-coupon", method: "put" };
      error.response = { status: 504, data: timeoutBody, headers: {} };
      throw error;
    });
    await expect(
      instance.put("/order/api/verify-coupon", { couponCode: "SAVE10" }, { quiet: true } as any),
    ).rejects.toBeTruthy();
    expect(toast.error).not.toHaveBeenCalled();
  });
});

// A 429 has one sentence, and a background read must not show it: the buyer did
// nothing, so the refusal is not theirs to read. Without the guard the quiet call
// below toasts.
describe("a quiet read that is retried says nothing", () => {
  const alwaysRateLimited = async (config: any) => {
    const error: any = new Error("429");
    error.config = { ...config, method: "get" };
    error.response = { status: 429, data: { message: "Too many requests" }, headers: {} };
    throw error;
  };

  // A fresh client per call: the rate-limit counter lives in the module, and
  // this test needs the first 429 (the "Optimizing your experience" branch).
  const freshClient = () => {
    let fresh: any;
    jest.isolateModules(() => {
      fresh = require("../../apps/user-ui/src/utils/axiosInstance").default;
    });
    fresh.defaults.adapter = alwaysRateLimited;
    return fresh;
  };

  // Nothing retries a 429 now, so each call is one attempt and the toast branch is
  // reached without waiting out a backoff. The spent count is kept because it is what
  // the old retry path read, and a regression that revived it would still be one
  // attempt here.
  const spent = { metadata: { retryCount: 3 } };

  it("fires nothing for a quiet read, and still speaks for a request the buyer made", async () => {
    await expect(
      freshClient().get("/product/api/get-products", { ...spent, quiet: true }),
    ).rejects.toBeTruthy();
    expect(toast.error).not.toHaveBeenCalled();
    expect(toast.loading).not.toHaveBeenCalled();

    await expect(freshClient().get("/product/api/get-products", spent)).rejects.toBeTruthy();
    // One sentence, and it is the truth about a refusal: the server refused it, nothing
    // was written, and nothing is going to retry it. This adapter sends no header, so the
    // words fall back to "in a moment" rather than naming a wait.
    expect(toast.error).toHaveBeenCalledWith(
      "The server refused it; try again in a moment.",
      expect.objectContaining({ id: "rate-limit-toast" }),
    );
    expect(toast.loading).not.toHaveBeenCalled();
  });
});
