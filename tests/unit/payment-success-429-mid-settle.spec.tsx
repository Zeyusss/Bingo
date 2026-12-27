/**
 * @jest-environment jsdom
 */
// What the page does when a look fails mid-settle - and the sentence it must not
// borrow.
//
// The settle poll draws from the same per-account limiter as every other buyer
// read (sixty a minute, keyed on the buyer's id), so a slow settle plus the page's
// own reads could get the buyer rate-limited by their own screen. Before this, any
// failed look became "We could not confirm this payment" - a verdict on the money
// written from an answer that said nothing about the order at all, and shown at the
// moment the payment was in doubt.
//
// Three things are pinned here: while a look can still be made the page keeps
// saying it is checking, when the latest look has no usable answer and the window
// is spent it says the check failed rather than the payment, and a refusal is not
// retried on the page's own schedule - the wait the server named is honoured, and
// two refusals in a row hand the next move to the buyer. A page that read the order
// successfully earlier and then lost an answer is the same case: the sentence is
// about the latest look, not about the window.
import { render, act, cleanup } from "@testing-library/react";

const params: { current: Record<string, string> } = { current: {} };
const push = jest.fn();

jest.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(params.current),
  useRouter: () => ({ push, replace: jest.fn(), prefetch: jest.fn(), back: jest.fn() }),
}));

type Look = { orders?: any[]; ordersMissing?: boolean; status?: number; retryAfter?: number; gate?: Promise<void> };
const script: { current: Look[]; calls: number } = { current: [], calls: 0 };

jest.mock("../../apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: {
    get: jest.fn(async (url: string) => {
      if (String(url).includes("whatsapp-link")) return { data: { url: null } };
      const next = script.current[Math.min(script.calls, script.current.length - 1)] ?? {};
      script.calls += 1;
      // A held look answers when the case lets it, which is how a slow answer and a
      // still-in-flight last look are pinned rather than argued.
      if (next.gate) await next.gate;
      if (next.status) {
        const error: any = new Error(`HTTP ${next.status}`);
        error.response = {
          status: next.status,
          data: next.retryAfter ? { retryAfter: next.retryAfter } : {},
          headers: {},
        };
        throw error;
      }
      // A resolved answer with no list at all, which the page must not read as an
      // empty one.
      if (next.ordersMissing) return { data: { success: true } };
      return { data: { orders: next.orders ?? [] } };
    }),
  },
}));

jest.mock("apps/user-ui/src/store", () => ({
  useStore: { setState: jest.fn(), getState: jest.fn(() => ({})) },
}));
jest.mock("canvas-confetti", () => ({ __esModule: true, default: jest.fn() }));

import PaymentSuccessPage from "../../apps/user-ui/src/app/(routes)/payment-success/page";

const SESSION = "cs_test_429";
const text = () => document.body.textContent ?? "";
const errors = jest.spyOn(console, "error").mockImplementation(() => {});

// Every timer in this file is the page's own; nothing else is allowed to run.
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
  script.current = [];
  script.calls = 0;
});

afterEach(() => {
  cleanup();
  jest.useRealTimers();
  push.mockClear();
});

describe("a rate-limited settle", () => {
  it("keeps saying it is checking, and never turns a refusal into a verdict on the money", async () => {
    script.current = [
      { orders: [] },
      { status: 429, retryAfter: 60 },
      { status: 429, retryAfter: 60 },
    ];
    render(<PaymentSuccessPage />);

    await act(async () => {});
    expect(text()).toContain("We are checking your payment");

    await run(120_000);

    // The window ended with the latest look unanswered: the sentence is about the
    // check, and the old one - which sounds like a verdict on the money - is gone.
    // (The first look here did succeed and found an empty list; the copy says the
    // latest check did not come back, which is true of this page.)
    expect(text()).toContain("We could not check just now");
    expect(text()).toContain("The last check did not come back, so we do not know yet whether it went through");
    // The server answered - with a refusal - so a sentence that says the page could
    // not reach it names a cause the evidence does not support.
    expect(text()).not.toContain("could not reach the server");
    expect(text()).not.toContain("We could not confirm this payment");
    expect(errors).toHaveBeenCalled();
  });

  it("treats a 500 the same way, because a failed look is a failed look", async () => {
    script.current = [{ orders: [] }, { status: 500 }, { status: 500 }];
    render(<PaymentSuccessPage />);

    await act(async () => {});
    expect(text()).toContain("We are checking your payment");

    await run(120_000);

    expect(text()).toContain("We could not check just now");
    expect(text()).toContain("The last check did not come back");
    expect(text()).not.toContain("could not reach the server");
    expect(text()).not.toContain("We could not confirm this payment");
  });

  it("honours the wait the server named instead of asking again on its own schedule", async () => {
    script.current = [
      { orders: [] },
      { status: 429, retryAfter: 60 },
      { status: 429, retryAfter: 60 },
    ];
    render(<PaymentSuccessPage />);
    await act(async () => {});

    // The second look happens on the first planned wait (2s), not sooner.
    await run(1_500);
    expect(script.calls).toBe(1);
    await run(1_000);
    expect(script.calls).toBe(2);

    // The third waits the sixty seconds the server asked for - not the 3s the
    // schedule would have used - and then the window is spent: two refusals.
    await run(30_000);
    expect(script.calls).toBe(2);
    await run(31_000);
    expect(script.calls).toBe(3);
    await run(120_000);
    expect(script.calls).toBe(3);
  });

  it("does not sit still while it is checking, because the backoff leaves it there for twenty seconds", async () => {
    // The reviewer sampled the DOM at 4, 9, 15, 25 and 40 seconds and found the
    // title, the buttons and the icon identical at all five, with no animation at
    // all: a page that says it is checking and looks hung.
    script.current = [{ orders: [] }];
    render(<PaymentSuccessPage />);
    await act(async () => {});
    await run(15_000);

    expect(text()).toContain("We are checking your payment");
    const icon = document.querySelector("svg");
    expect(String(icon?.getAttribute("class") ?? "").split(/\s+/)).toContain("animate-pulse");
  });

  // Seven looks is this page's own count. The real app sends eight: the page mounts
  // twice on first paint, because the root provider swaps its children from a bare
  // fragment to the WebSocket wrapper once useUser resolves (providers.tsx), so the
  // immediate look goes out from both mounts. That extra request is the provider's,
  // not the schedule's, and it has its own row.
  it("asks for the whole window in seven looks, not thirteen", async () => {
    script.current = [{ orders: [] }];
    render(<PaymentSuccessPage />);
    await act(async () => {});

    await run(120_000);

    // One look on mount, then the six spaced ones: the window is kept, the count
    // is not - and the page has stopped by the time it says it could not confirm.
    expect(script.calls).toBe(7);
    expect(text()).toContain("We could not confirm this payment");
  });

  // The buyer must never read "the last check did not come back" while that check
  // is still in flight. Before the fix the window-spent branch fired from the
  // request's start, so the seventh look's own answer was cancelled by the timer
  // that was supposed to wait for it.
  it("waits for the last look to answer before saying it did not come back", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    script.current = [
      { orders: [] },
      { orders: [] },
      { orders: [] },
      { orders: [] },
      { orders: [] },
      { orders: [] },
      { orders: [], gate },
    ];
    render(<PaymentSuccessPage />);
    await act(async () => {});

    // The whole window's waits pass with the seventh look still held.
    await run(120_000);
    expect(script.calls).toBe(7);
    expect(text()).toContain("We are checking your payment");
    expect(text()).not.toContain("The last check did not come back");

    // When it answers - with an empty list, and the window spent - the page knows it
    // checked and found nothing placed, which is a different sentence again.
    await act(async () => {
      release();
    });
    await act(async () => {});
    expect(text()).toContain("We could not confirm this payment");
    expect(text()).not.toContain("The last check did not come back");
  });

  // An answer that arrives after the next planned wait has begun is still the
  // answer to the look that asked. Before the fix the next `checks` bump cancelled
  // it, so a slow success was thrown away and the page kept asking.
  it("does not throw away an answer that arrives late in the window", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    script.current = [
      { orders: [] },
      {
        orders: [{ sessionId: SESSION, id: "ord_slow", status: "Paid", paymentMethod: "card" }],
        gate,
      },
      { orders: [] },
    ];
    render(<PaymentSuccessPage />);
    await act(async () => {});

    // The second look starts at 2s and is still held well past the 3s mark the
    // schedule would have used for the third.
    await run(20_000);
    expect(script.calls).toBe(2);

    await act(async () => {
      release();
    });
    await act(async () => {});
    expect(text()).toContain("Payment Successful");
  });

  // The boundary the cut exists to hold: a list that arrived counts as an answer
  // even when it is empty, and a response that carries no list does not count at
  // all. Before this, a missing list was read as an empty one, so the last look
  // printed "We could not confirm this payment" from an answer that never came.
  it("counts a valid empty list as an answer at the budget boundary", async () => {
    script.current = [{ orders: [] }];
    render(<PaymentSuccessPage />);
    await act(async () => {});

    await run(120_000);

    // The page checked and found nothing placed: that is what it says.
    expect(text()).toContain("We could not confirm this payment");
    expect(text()).not.toContain("The last check did not come back");
  });

  it("does not count a response with no list as an answer", async () => {
    script.current = [{ ordersMissing: true }];
    render(<PaymentSuccessPage />);
    await act(async () => {});

    await run(120_000);

    // No list, no answer: the sentence stays about the check.
    expect(text()).toContain("We could not check just now");
    expect(text()).toContain("The last check did not come back");
    expect(text()).not.toContain("We could not confirm this payment");
  });

  // The last look answers - and the body carries no list. The buyer must read that
  // the check did not come back, not that the payment could not be confirmed: a
  // response without the list is a no-answer, and this asserts the sentence rather
  // than the view name, because the sentence is what the buyer reads.
  it("says the check did not come back when the last look answers without a list", async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    script.current = [
      { orders: [] },
      { orders: [] },
      { orders: [] },
      { orders: [] },
      { orders: [] },
      { orders: [] },
      { ordersMissing: true, gate },
    ];
    render(<PaymentSuccessPage />);
    await act(async () => {});

    await run(120_000);
    expect(script.calls).toBe(7);
    // Still in flight: the page has not called the window over.
    expect(text()).toContain("We are checking your payment");

    await act(async () => {
      release();
    });
    await act(async () => {});

    expect(text()).toContain("We could not check just now");
    expect(text()).toContain("The last check did not come back");
    expect(text()).not.toContain("We could not confirm this payment");
  });
});
