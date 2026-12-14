/**
 * @jest-environment jsdom
 */
// One retry owner, measured on the real instance.
//
// The page's looks go through the shared Axios instance, whose 429 interceptor used
// to re-send a refused GET once before the caller ever saw the refusal. That was the
// wrong default for a poll that owns its own window - one refused look became two
// requests, and the second was refused too - and nothing retries a 429 now
// (packages/utils/http/retry-policy.ts). This spec keeps the real instance and swaps
// its transport instead: the adapter is the network, and every count below is a
// request that actually left.
//
// The page's other specs replace the instance with a mock, so they cannot see any
// of that. This one keeps the real instance and swaps its transport instead: the
// adapter is the network, and every count below is a request that actually left.
import { render, act, cleanup } from "@testing-library/react";

const params: { current: Record<string, string> } = { current: {} };
const push = jest.fn();

jest.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(params.current),
  useRouter: () => ({ push, replace: jest.fn(), prefetch: jest.fn(), back: jest.fn() }),
}));
jest.mock("apps/user-ui/src/store", () => ({
  useStore: { setState: jest.fn(), getState: jest.fn(() => ({})) },
}));
jest.mock("canvas-confetti", () => ({ __esModule: true, default: jest.fn() }));
// The interceptor speaks through react-hot-toast; the page speaks through its own
// copy. On a money screen there must be one voice about one failure.
jest.mock("react-hot-toast", () => ({
  __esModule: true,
  toast: { loading: jest.fn(), error: jest.fn(), dismiss: jest.fn() },
  default: { loading: jest.fn(), error: jest.fn(), dismiss: jest.fn() },
}));

import { toast as hotToast } from "react-hot-toast";
import axiosInstance from "../../apps/user-ui/src/utils/axiosInstance";
import PaymentSuccessPage from "../../apps/user-ui/src/app/(routes)/payment-success/page";

const SESSION = "cs_test_owner";
const ORDER_LOOK = "/order/api/get-user-orders";
const text = () => document.body.textContent ?? "";
jest.spyOn(console, "error").mockImplementation(() => {});

// Every look that left, in order.
const sent: string[] = [];
// What the transport answers, by index of the look.
let answers: Array<{ status: number; orders?: any[] }> = [];

const run = async (ms: number, step = 500) => {
  for (let elapsed = 0; elapsed < ms; elapsed += step) {
    await act(async () => {
      jest.advanceTimersByTime(step);
    });
  }
};

beforeEach(() => {
  jest.useFakeTimers();
  params.current = { sessionId: SESSION };
  sent.length = 0;
  answers = [];
  axiosInstance.defaults.adapter = async (config: any) => {
    const url = String(config.url ?? "");
    if (url.includes("whatsapp-link")) {
      return { data: { url: null }, status: 200, statusText: "OK", headers: {}, config };
    }
    const look = sent.length;
    sent.push(url);
    const next = answers[Math.min(look, answers.length - 1)] ?? { status: 200, orders: [] };
    if (next.status !== 200) {
      const error: any = new Error(`Request failed with status code ${next.status}`);
      error.isAxiosError = true;
      error.config = config;
      error.response = {
        status: next.status,
        statusText: "Too Many Requests",
        headers: { "retry-after": "60" },
        data: {},
        config,
      };
      throw error;
    }
    return { data: { orders: next.orders ?? [] }, status: 200, statusText: "OK", headers: {}, config };
  };
});

afterEach(() => {
  cleanup();
  jest.useRealTimers();
  push.mockClear();
  (hotToast.loading as jest.Mock).mockClear();
  (hotToast.error as jest.Mock).mockClear();
});

describe("the settle poll on the shared instance", () => {
  it("sends one request per look, because the page is the retry owner", async () => {
    answers = [{ status: 200, orders: [] }, { status: 429 }, { status: 429 }];
    render(<PaymentSuccessPage />);
    await act(async () => {});

    await run(120_000);

    // Three looks, three requests. Before this change each refusal was re-sent once
    // inside the interceptor, so this count was four and every one of them spent the
    // buyer's own allowance.
    expect(sent.filter((url) => url.includes(ORDER_LOOK))).toHaveLength(3);
    expect(text()).toContain("We could not check just now");
    expect(text()).not.toContain("We could not confirm this payment");
    // One voice about one failure: the page's copy is the only thing the buyer reads
    // about it. Without `quiet`, the interceptor would say "Server is busy. Retrying
    // automatically..." beside a page that says it does not know.
    expect(hotToast.loading).not.toHaveBeenCalled();
    expect(hotToast.error).not.toHaveBeenCalled();
  });

  it("sends a refused read once for a caller that did not ask for quiet too", async () => {
    answers = [{ status: 429 }];
    const refused = axiosInstance.get(ORDER_LOOK).then(
      () => "answered",
      () => "refused",
    );
    await run(120_000);
    await act(async () => {});

    // One send. The interceptor used to send the refused read once more - the
    // `_rateLimitRetry` flag stopped it at one extra send even though the retry budget
    // is three - and that extra send was another request against the same allowance.
    expect(sent).toHaveLength(1);
    expect(await refused).toBe("refused");
    // And it does speak, which is what the settle look's `quiet` buys: the same
    // interceptor, the same refusal, one voice or none depending on the caller.
    // The adapter sends retry-after: 60, so the sentence names the wait the server named
    // instead of calling an hour "a moment".
    expect(hotToast.error).toHaveBeenCalledWith(
      "The server refused it; try again in 1 minute.",
      expect.objectContaining({ id: "rate-limit-toast" }),
    );
  });
});
