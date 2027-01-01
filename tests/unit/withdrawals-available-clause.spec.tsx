/**
 * @jest-environment jsdom
 */
import React from "react";
import { render, screen, cleanup, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const getMock = jest.fn();
jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...args: any[]) => getMock(...args), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(""),
  usePathname: () => "/dashboard/withdrawals",
}));
jest.mock("react-hot-toast", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

import { availableClauseOf, explainAvailable } from "../../apps/seller-ui/src/app/(routes)/dashboard/withdrawals/page";
import WithdrawalsPage from "../../apps/seller-ui/src/app/(routes)/dashboard/withdrawals/page";

/**
 * The clause names ONE bucket, and which one is a judgement, not an accident: a seller whose
 * available figure is lower than they expected gets the bucket that took the most, and a tie
 * goes to the hold because nothing else on the page mentions it.
 */
const none = {
  heldMinor: 0,
  awaitingRemittanceMinor: 0,
  pendingReleaseMinor: 0,
  withdrawnMinor: 0,
};

describe("explainAvailable", () => {
  it("names nothing when every bucket is zero", () => {
    expect(explainAvailable(none)).toBeNull();
  });

  it("names the hold when a case is holding money", () => {
    expect(explainAvailable({ ...none, heldMinor: 18000 })).toEqual({
      bucket: "held",
      amountMinor: 18000,
    });
  });

  it("names cash a courier has not remitted", () => {
    expect(explainAvailable({ ...none, awaitingRemittanceMinor: 45000 })).toEqual({
      bucket: "awaitingRemittance",
      amountMinor: 45000,
    });
  });

  it("names earnings whose release has not come round", () => {
    expect(explainAvailable({ ...none, pendingReleaseMinor: 30000 })).toEqual({
      bucket: "pendingRelease",
      amountMinor: 30000,
    });
  });

  it("names a payout already made", () => {
    expect(explainAvailable({ ...none, withdrawnMinor: 90000 })).toEqual({
      bucket: "withdrawn",
      amountMinor: 90000,
    });
  });

  it("names the larger of two non-zero buckets instead of concatenating them", () => {
    expect(explainAvailable({ ...none, heldMinor: 5000, pendingReleaseMinor: 30000 })).toEqual({
      bucket: "pendingRelease",
      amountMinor: 30000,
    });
  });

  it("breaks a tie in favour of the hold, the one bucket nothing else on the page mentions", () => {
    expect(explainAvailable({ ...none, withdrawnMinor: 12000, heldMinor: 12000 })).toEqual({
      bucket: "held",
      amountMinor: 12000,
    });
    expect(
      explainAvailable({ ...none, withdrawnMinor: 12000, awaitingRemittanceMinor: 12000 }),
    ).toEqual({ bucket: "awaitingRemittance", amountMinor: 12000 });
  });

  it("treats a negative amount as nothing to name, and an unusable one as unread", () => {
    // Negative clamps to zero, and a bucket of zero is not named.
    expect(
      explainAvailable({
        heldMinor: -500,
        awaitingRemittanceMinor: 0,
        pendingReleaseMinor: 0,
        withdrawnMinor: 0,
      }),
    ).toBeNull();
    // NaN is not a figure of zero: it is a figure that could not be read, and the clause says so
    // rather than ranking it as the smallest bucket.
    expect(
      explainAvailable({
        heldMinor: 0,
        awaitingRemittanceMinor: Number.NaN,
        pendingReleaseMinor: 0,
        withdrawnMinor: 0,
      }),
    ).toEqual({ bucket: "amountUnread" });
  });
});

describe("a payload that did not carry the pending-release figure", () => {
  // The verifier produced this by removing `pendingReleaseMinor` from the wallet payload: the
  // balance still read 94.80 - correct, it is the endpoint's own available figure - and the
  // sentence "3,460.80 is earned but not released yet" disappeared, replaced by the courier
  // remittance sentence. No NaN, no dash, no refusal: a different true fact took its place, and
  // 3,460.80 of unreleased earnings went unmentioned on the screen that exists to explain it.
  const absent = {
    heldMinor: 0,
    awaitingRemittanceMinor: 5000,
    pendingReleaseMinor: undefined,
    withdrawnMinor: 0,
  };

  it("refuses to rank the buckets rather than ranking a missing figure as zero", () => {
    expect(explainAvailable(absent)).toEqual({ bucket: "pendingReleaseUnread" });
  });

  it("does not let the remittance sentence stand in for it", () => {
    const explanation = explainAvailable(absent);

    // The larger bucket is not the explanation while one of the buckets cannot be read: naming
    // it is a true fact offered in place of the one the seller needs.
    expect(explanation).not.toEqual({ bucket: "awaitingRemittance", amountMinor: 5000 });
  });

  it("says the figure could not be read, and names no amount", () => {
    const sentence = availableClauseOf("pendingReleaseUnread", "");

    expect(sentence).toMatch(/could not be read/);
    expect(sentence).toMatch(/still waiting to be released/);
    // No figure, because the page has none to give: a number here would be invented.
    expect(sentence).not.toMatch(/\d/);
  });

  it("still ranks normally when the figure is there", () => {
    expect(explainAvailable({ ...absent, pendingReleaseMinor: 346080 })).toEqual({
      bucket: "pendingRelease",
      amountMinor: 346080,
    });
  });

  it("is reached from the page, which passes the figure through as absent", () => {
    // The module alone is not the fix: the page defaulted the figure to zero before calling it,
    // so the unread branch was unreachable - the same shape as the balance's own `?? 0`.
    const page = require("fs").readFileSync(
      require("path").join(
        __dirname,
        "../../apps/seller-ui/src/app/(routes)/dashboard/withdrawals/page.tsx",
      ),
      "utf8",
    ) as string;

    expect(page).toContain("pendingReleaseMinor: pendingReleaseMinorOf(wallet.data)");
    expect(page).not.toContain("pendingReleaseMinor: Number(wallet.data?.pendingReleaseMinor ?? 0)");
  });
});

describe("a payload that did not carry the remittance or withdrawn figure", () => {
  const none = {
    heldMinor: 0,
    awaitingRemittanceMinor: 0,
    pendingReleaseMinor: 0,
    withdrawnMinor: 0,
  };

  // The pre-cut behaviour, driven: with awaitingRemittanceMinor defaulted to 0 at the call site,
  // a payload that did not carry it still names a smaller bucket that did arrive - a true fact
  // used to explain a figure it does not explain.
  it("says it cannot tell rather than naming the bucket it happens to have", () => {
    expect(explainAvailable({ ...none, heldMinor: 18000, awaitingRemittanceMinor: undefined })).toEqual({
      bucket: "amountUnread",
    });
    // And the sentence names no bucket and no amount.
    const sentence = availableClauseOf("amountUnread", "");
    expect(sentence).toBe(
      "An amount behind this figure could not be read just now, so we cannot say which part of your earnings it leaves out. Reload the page to read it again.",
    );
    expect(sentence).not.toMatch(/on hold|paid out|courier|released/);
    expect(sentence).not.toMatch(/\d/);
  });

  it("says the same when the withdrawn figure is the one that did not arrive", () => {
    expect(explainAvailable({ ...none, heldMinor: 18000, withdrawnMinor: undefined })).toEqual({
      bucket: "amountUnread",
    });
  });


  // The reviewer's drive: with the hold absent and the courier figure present, the pre-cut code
  // answers the courier sentence - a true fact about a bucket that may not be the largest one, and
  // the hold is the bucket most likely to be it.
  it("says it cannot tell when the hold is the figure that did not arrive", () => {
    expect(
      explainAvailable({
        heldMinor: undefined,
        awaitingRemittanceMinor: 18000,
        pendingReleaseMinor: 0,
        withdrawnMinor: 0,
      }),
    ).toEqual({ bucket: "amountUnread" });
  });

  it("still names a bucket when all three figures arrived", () => {
    expect(explainAvailable({ ...none, heldMinor: 18000 })).toEqual({ bucket: "held", amountMinor: 18000 });
  });
});

describe("on the page, with one of the two figures missing from the payload", () => {
  const SENTENCE =
    "An amount behind this figure could not be read just now, so we cannot say which part of your earnings it leaves out. Reload the page to read it again.";

  const serveWallet = (wallet: Record<string, unknown>) => {
    getMock.mockImplementation((url: string) => {
      if (String(url).includes("/seller/wallet")) {
        return Promise.resolve({ data: { success: true, statement: [], wallet } });
      }
      if (String(url).includes("/payout-destinations")) {
        return Promise.resolve({ data: { success: true, destinations: [], rails: [], coolingMinutes: 1440 } });
      }
      return Promise.resolve({ data: { success: true, withdrawals: [] } });
    });
  };

  const mountPage = async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      React.createElement(QueryClientProvider, { client }, React.createElement(WithdrawalsPage)),
    );
    await waitFor(() => expect(getMock).toHaveBeenCalled());
  };

  afterEach(() => {
    cleanup();
    jest.clearAllMocks();
  });

  // The pre-cut defect, driven at the call site rather than at the helper: with the figure
  // defaulted to 0 there, this payload names the hold - a true fact explaining a figure it does
  // not explain.
  it("says it cannot tell when the remittance figure did not arrive", async () => {
    serveWallet({ currency: "EGP", withdrawalsOpen: true, availableMinor: 45000, owedMinor: 0, pendingRequestMinor: 0, heldMinor: 18000, pendingReleaseMinor: 0, withdrawnMinor: 0 });
    await mountPage();

    expect(await screen.findByText(SENTENCE)).toBeTruthy();
    // No bucket is named, and no amount is printed in the clause.
    expect(screen.queryByText(/is on hold while we settle a case/)).toBeNull();
    expect(screen.queryByText(/cash a courier has not handed over/)).toBeNull();
  });

  it("says it cannot tell when the hold did not arrive, rather than naming the courier", async () => {
    serveWallet({ currency: "EGP", withdrawalsOpen: true, availableMinor: 45000, owedMinor: 0, pendingRequestMinor: 0, awaitingRemittanceMinor: 18000, pendingReleaseMinor: 0, withdrawnMinor: 0 });
    await mountPage();

    expect(await screen.findByText(SENTENCE)).toBeTruthy();
    expect(screen.queryByText(/cash a courier has not handed over/)).toBeNull();
  });

  it("says the same when the withdrawn figure did not arrive", async () => {
    serveWallet({ currency: "EGP", withdrawalsOpen: true, availableMinor: 45000, owedMinor: 0, pendingRequestMinor: 0, heldMinor: 18000, awaitingRemittanceMinor: 0, pendingReleaseMinor: 0 });
    await mountPage();

    expect(await screen.findByText(SENTENCE)).toBeTruthy();
    expect(screen.queryByText(/is on hold while we settle a case/)).toBeNull();
  });

  // And the other side: with all three there, the page still names the bucket that took the most.
  it("still names the hold when every figure arrived", async () => {
    serveWallet({ currency: "EGP", withdrawalsOpen: true, availableMinor: 45000, owedMinor: 0, pendingRequestMinor: 0, heldMinor: 18000, awaitingRemittanceMinor: 0, pendingReleaseMinor: 0, withdrawnMinor: 0 });
    await mountPage();

    expect(await screen.findByText(/is on hold while we settle a case/)).toBeTruthy();
    expect(screen.queryByText(SENTENCE)).toBeNull();
  });
});

// The clause is the site that hedged first, and the other three follow it. Pinned as a claim rather than
// as a sentence: the money can go to the buyer, because a no-refund or replacement decision sends none of
// it and a partial refund sends part, so "goes to the buyer" would be false in three of four outcomes.
describe("the held clause hedges the buyer's half", () => {
  it("says the money can go to the buyer, not that it does", () => {
    const sentence = availableClauseOf("held", "180.00 EGP");
    expect(sentence).toContain("stops being held");
    expect(sentence).toContain("can go to them");
    expect(sentence).not.toMatch(/goes to the buyer/);
  });
});
