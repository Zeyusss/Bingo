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
