/**
 * @jest-environment jsdom
 */
// Cancelling a withdrawal request gives the request's amount back to `availableMinor` and
// nothing else. The toast used to say "The money is back in your available balance" on any
// 2xx, including when a refund or chargeback had taken the balance down since, so a seller
// who was short was told the opposite of what the card above it said.
//
// The claim is now made only when available, read before the cancel and after it, rose by
// exactly the request's amount. The page already owns the sentence for a shortfall
// (shortfallSentenceOf), so a shortfall gets that one, and no new copy was written.
jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(""),
  usePathname: () => "/dashboard/withdrawals",
}));
jest.mock("react-hot-toast", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

import { render, waitFor, cleanup, fireEvent } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { toast } from "react-hot-toast";
import axiosInstance from "apps/seller-ui/src/utils/axiosInstance";
import { markReauthDeclined } from "apps/seller-ui/src/utils/reauth-prompt";
import { markToastShown } from "apps/seller-ui/src/utils/error-toast";
import WithdrawalsPage, {
  cancelToastOf,
  shortfallSentenceOf,
} from "../../apps/seller-ui/src/app/(routes)/dashboard/withdrawals/page";

const http = axiosInstance as any;
const success = (toast as any).success as jest.Mock;

const BACK = "Request cancelled. The money is back in your available balance.";
const AMOUNT = 450000;

describe("cancelToastOf", () => {
  const base = { amountMinor: AMOUNT, owedMinor: 0, heldMinor: 0 };

  it("claims the money is back only when available rose by exactly the request's amount", () => {
    expect(
      cancelToastOf({ ...base, availableBeforeMinor: 120000, availableAfterMinor: 120000 + AMOUNT }),
    ).toBe(BACK);
  });

  it("does not claim it on a positive balance that did not rise by the amount", () => {
    // Positive after, so a test for "available is positive" would say the money is back.
    for (const after of [120000, 120000 + AMOUNT - 1, 120000 + AMOUNT + 1, 120000 + 2 * AMOUNT]) {
      expect(
        cancelToastOf({ ...base, availableBeforeMinor: 120000, availableAfterMinor: after }),
      ).toBe("Request cancelled.");
    }
  });

  it("makes no claim when either reading is missing", () => {
    expect(cancelToastOf({ ...base, availableBeforeMinor: null, availableAfterMinor: 570000 })).toBe(
      "Request cancelled.",
    );
    expect(cancelToastOf({ ...base, availableBeforeMinor: 120000, availableAfterMinor: null })).toBe(
      "Request cancelled.",
    );
  });

  it("gives a shortfall the sentence the page already has", () => {
    const input = { ...base, availableBeforeMinor: 0, availableAfterMinor: 0, owedMinor: 30000, heldMinor: 0 };
    expect(cancelToastOf(input)).toBe(
      `Request cancelled. ${shortfallSentenceOf({ owedMinor: 30000, heldMinor: 0 })}`,
    );
    expect(cancelToastOf(input)).not.toContain("money is back");
  });
});

const row = {
  id: "w1",
  requestedAt: "2026-12-08T09:15:00.000Z",
  amountMinor: AMOUNT,
  currency: "EGP",
  status: "pending",
  methodMasked: "•••• 4417",
  decisionNote: null,
  settlementExpectation: "Instant",
  payRefusedAt: null,
};

type Wallet = { availableMinor: number; owedMinor?: number; heldMinor?: number };

// The wallet the page reads changes at the moment the cancel is accepted: `after` is what
// the next read returns. The read before the cancel returns `before`.
const mount = async (before: Wallet, after: Wallet) => {
  let current: Wallet = before;
  http.get.mockImplementation((url: string) => {
    if (url.includes("/seller/wallet")) {
      return Promise.resolve({
        data: {
          success: true,
          wallet: {
            currency: "EGP",
            owedMinor: 0,
            heldMinor: 0,
            pendingRequestMinor: AMOUNT,
            refundReservedMinor: 0,
            withdrawalsOpen: true,
            ...current,
          },
        },
      });
    }
    if (url.includes("/seller/payout-destinations")) {
      return Promise.resolve({
        data: {
          success: true,
          destinations: [{ id: "d1", type: "wallet", masked: "•••• 4417", isDefault: true, archivedAt: null }],
        },
      });
    }
    if (url.includes("/seller/withdrawals")) {
      return Promise.resolve({ data: { success: true, withdrawals: [row] } });
    }
    return Promise.resolve({ data: { success: true } });
  });
  http.post.mockImplementation(() => {
    current = after;
    return Promise.resolve({
      data: { success: true, withdrawal: { ...row, status: "cancelled" } },
    });
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const utils = render(
    <QueryClientProvider client={client}>
      <WithdrawalsPage />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(utils.container.textContent).toContain("4,500.00"));
  return utils;
};

const cancelAndRead = async (before: Wallet, after: Wallet): Promise<string> => {
  const utils = await mount(before, after);
  const button = Array.from(utils.container.querySelectorAll("button")).find(
    (node) => node.textContent?.trim() === "Cancel",
  );
  expect(button).toBeTruthy();
  fireEvent.click(button!);
  await waitFor(() => expect(success).toHaveBeenCalledTimes(1));
  return String(success.mock.calls[0][0]);
};

beforeEach(() => {
  jest.clearAllMocks();
});
afterEach(cleanup);

describe("the withdrawals page toast after a cancel", () => {
  it("says the money is back when available rose by the request's amount", async () => {
    const text = await cancelAndRead(
      { availableMinor: 120000 },
      { availableMinor: 120000 + AMOUNT },
    );
    expect(text).toBe(BACK);
  });

  it("gives a seller who is now short the shortfall sentence, not 'the money is back'", async () => {
    const text = await cancelAndRead(
      { availableMinor: 120000 },
      { availableMinor: 0, owedMinor: 30000 },
    );
    expect(text).not.toContain("money is back");
    expect(text).toBe(`Request cancelled. ${shortfallSentenceOf({ owedMinor: 30000, heldMinor: 0 })}`);
  });

  it("does not claim it when available is positive but rose by a different amount", async () => {
    // A refund took 100,000 off the balance while the request was cancelled, so available
    // rose by 350,000 and is positive. Positive is not the same as "back".
    const text = await cancelAndRead(
      { availableMinor: 120000 },
      { availableMinor: 120000 + AMOUNT - 100000 },
    );
    expect(text).toBe("Request cancelled.");
  });

  it("does not claim it when another deposit landed with the cancel", async () => {
    const text = await cancelAndRead(
      { availableMinor: 120000 },
      { availableMinor: 120000 + AMOUNT + 200000 },
    );
    expect(text).toBe("Request cancelled.");
  });
});

// The other toast on this page. Everything above is about the success toast's claim on the
// money; this block is about the error toast a money route's re-auth refusal raised after the
// seller had already answered it by cancelling the password prompt. The interceptor marks the
// rejection when the prompt's answer is no (markReauthDeclined, reauth-prompt.ts), and the page
// must not put the route's sentence in a red toast beside the prompt it just closed. Both of the
// page's money catches are covered here, because the guard is written twice and a fix that
// reaches one of them is the same defect on the other. It runs on the harness above rather than
// a second mount, and it imports the real mark so this spec fails if the page ever guards on a
// flag the interceptor does not set.
const errorToast = (toast as any).error as jest.Mock;
const REFUSAL = "Confirm your password before changing where your money is sent.";

const refused = (declined: boolean) => {
  const error: any = new Error(REFUSAL);
  error.response = { status: 403, data: { code: "REAUTH_REQUIRED", message: REFUSAL } };
  if (declined) markReauthDeclined(error);
  return error;
};

// `action` picks which of the page's two money calls is refused: the request itself, or the
// cancel of the row below it.
const refuseWith = async (action: "request" | "cancel", makeError: () => any) => {
  const utils = await mount({ availableMinor: 120000 }, { availableMinor: 120000 });
  http.post.mockImplementation(() => Promise.reject(makeError()));
  if (action === "request") {
    const input = utils.container.querySelector('input[placeholder="0.00"]') as HTMLInputElement;
    fireEvent.change(input, { target: { value: "100" } });
  }
  const label = action === "request" ? "Request withdrawal" : "Cancel";
  const button = Array.from(utils.container.querySelectorAll("button")).find(
    (node) => node.textContent?.trim() === label,
  );
  expect(button).toBeTruthy();
  fireEvent.click(button!);
  await waitFor(() => expect(http.post).toHaveBeenCalled());
  // The mutation has settled by here; a toast raised from onError would already be recorded.
  await new Promise((resolve) => setTimeout(resolve, 50));
};

const refuseAfter = (action: "request" | "cancel", declined: boolean) =>
  refuseWith(action, () => refused(declined));

// The interceptor toasts a 429 itself, and the page cannot see that it did - so one refused
// request showed the same sentence twice. The page now asks errorToastText, which answers null
// when the answer carries the interceptor's marker. Both money calls are covered, for the same
// reason the block above covers both: the guard is written twice.
describe("an answer the interceptor already toasted", () => {
  const toasted = (message: string) => () => {
    const error: any = new Error(message);
    error.response = { status: 429, data: { message } };
    markToastShown(error);
    return error;
  };

  it("raises no error toast on the cancel, because the interceptor already showed it", async () => {
    await refuseWith("cancel", toasted("You have cancelled ten requests this hour."));
    expect(errorToast).not.toHaveBeenCalled();
  });

  it("raises no error toast on the request itself", async () => {
    await refuseWith("request", toasted("You have tried to withdraw ten times this hour."));
    expect(errorToast).not.toHaveBeenCalled();
  });

  it("still raises the sentence when the answer carries no marker", async () => {
    // The same 429 shape without the marker: an interceptor that did not toast leaves the page to
    // say it, so the guard cannot be "skip every 429".
    await refuseWith("cancel", () => {
      const error: any = new Error("You have cancelled ten requests this hour.");
      error.response = { status: 429, data: { message: "You have cancelled ten requests this hour." } };
      return error;
    });
    expect(errorToast).toHaveBeenCalledTimes(1);
    expect(String(errorToast.mock.calls[0][0])).toBe("You have cancelled ten requests this hour.");
  });
});

describe("a re-auth refusal (REAUTH_REQUIRED) whose password prompt the seller declined", () => {
  it("raises no error toast on the cancel, because the prompt's answer was already the cancel", async () => {
    await refuseAfter("cancel", true);
    expect(errorToast).not.toHaveBeenCalled();
  });

  it("still raises the page's sentence for a cancel refusal the seller never answered", async () => {
    await refuseAfter("cancel", false);
    expect(errorToast).toHaveBeenCalledTimes(1);
    expect(String(errorToast.mock.calls[0][0])).toBe(REFUSAL);
  });

  it("raises no error toast on the request itself, which is the screen the seller actually saw", async () => {
    await refuseAfter("request", true);
    expect(errorToast).not.toHaveBeenCalled();
  });

  it("still raises the page's sentence for a request refusal the seller never answered", async () => {
    await refuseAfter("request", false);
    expect(errorToast).toHaveBeenCalledTimes(1);
    expect(String(errorToast.mock.calls[0][0])).toBe(REFUSAL);
  });
});
