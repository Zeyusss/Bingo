/**
 * @jest-environment jsdom
 */
// What the withdrawals page shows when the balance is under zero.
//
// The ledger's sum can go negative - a chargeback for more than the shop has earned - and the
// screen must not print that. A headline of minus 200.00 above a form that offers "up to 0.00"
// is two numbers disagreeing about the same thing, and the seller cannot tell which one the
// request will be measured against. So the endpoint sends zero plus the shortfall on its own
// line, and this renders the page to check the two arrive as one story.
jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(""),
  usePathname: () => "/dashboard/withdrawals",
}));

jest.mock("react-hot-toast", () => ({
  toast: { success: jest.fn(), error: jest.fn() },
}));

import React from "react";
import { render, waitFor, cleanup, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import axiosInstance from "apps/seller-ui/src/utils/axiosInstance";
import WithdrawalsPage from "../../apps/seller-ui/src/app/(routes)/dashboard/withdrawals/page";

const http = axiosInstance as any;

// "bank" is not one of the seven issuers the ceiling prices, so this fixture was rendering the
// no-issuer arm while claiming to be a destination that can receive money. A real rail, so the
// cases below pin the sentence a seller with a usable channel actually reads.
const liveDestination = {
  id: "d1",
  type: "bank_card",
  masked: "•••• 4821",
  verifiedStatus: "verified",
  isDefault: true,
  payableAfter: null,
  capability: { state: "live", payable: true, reason: null },
};

const serve = (wallet: Record<string, any>, statement: any[] = [], destinations: any[] = []) => {
  http.get.mockImplementation((url: string) => {
    if (url.includes("/seller/wallet")) {
      return Promise.resolve({
        data: {
          success: true,
          statement,
          wallet: {
            currency: "EGP",
            pendingRequestMinor: 0,
            withdrawalsOpen: true,
            caveat: "These figures are what the platform has recorded for your shop so far.",
            ...wallet,
          },
        },
      });
    }
    if (url.includes("/payout-destinations")) {
      return Promise.resolve({ data: { destinations } });
    }
    return Promise.resolve({ data: { withdrawals: [] } });
  });
};

const renderPage = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    React.createElement(QueryClientProvider, { client }, React.createElement(WithdrawalsPage)),
  );
};

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

it("shows nothing available and the shortfall, never a negative headline", async () => {
  // A destination is served here on purpose. "Two places say 0.00 and agree" is a claim about a
  // seller who can act on the figure; with nothing that can receive money the form's line is
  // suppressed instead of agreeing with the headline, and the case below is the one that says so.
  serve({ availableMinor: 0, owedMinor: 20000 }, [], [liveDestination]);

  renderPage();

  // The headline prints 0.00 and the field explains the grey button rather than offering a
  // ceiling: the balance, the channel's smallest payout, and the conclusion. A real rail is served
  // here on purpose - the fixture used to carry "bank", which is not one of the seven issuers the
  // ceiling module prices, so this case was pinning the no-issuer arm's sentence.
  await waitFor(() => expect(screen.getAllByText(/0\.00 EGP/).length).toBeGreaterThanOrEqual(2));
  // findByText: the field's sentence needs the destination list as well as the wallet, and the
  // headline above arrives with the wallet alone.
  expect(
    await screen.findByText(
      "You have 0.00 EGP available, and the smallest payout on this channel is 5.00 EGP, so nothing can be asked for yet.",
    ),
  ).toBeTruthy();
  const shortfall = screen.getByText(/200\.00 EGP short/);
  // The whole sentence, because what row 1176 changed is what it stopped saying: it names no
  // cause and points at the movements card, which is the only thing on the page that stays
  // true when a fourth cause appears.
  expect(shortfall.textContent?.replace(/\s+/g, " ").trim()).toBe(
    "You are 200.00 EGP short: more has come off your balance than your orders have earned. " +
      "The movements below show where it went. New orders pay that down before anything can be withdrawn.",
  );
  expect(shortfall.textContent).not.toMatch(/refunds and chargebacks|chargeback/i);
  // The minus sign never reaches the screen.
  expect(screen.queryByText(/-200\.00 EGP/)).toBeNull();
});

it("offers no ceiling at all when no destination can receive money", async () => {
  // Absolute, not "no positive ceiling": at 0.00 the old line still told the seller to choose a
  // destination from a picker that had none, and said "right now" about a state that lasts until
  // they add a rail. The headline is where the balance is read; this line is the offer.
  serve({ availableMinor: 0, owedMinor: 0 }, [], []);

  renderPage();

  await waitFor(() => expect(screen.getByText("0.00 EGP")).toBeTruthy());
  expect(screen.queryByText(/You can withdraw up to/)).toBeNull();
});

it("says nothing about a shortfall when the balance is positive", async () => {
  serve({ availableMinor: 45000, owedMinor: 0 });

  renderPage();

  await waitFor(() => expect(screen.getByText("450.00 EGP")).toBeTruthy());
  expect(screen.queryByText(/short:/)).toBeNull();
});

// The clause that names the bucket explaining a lower-than-expected available figure. One
// clause, only when a bucket is non-zero, and never beside the shortfall sentence.
it("names the bucket holding the money when a case is holding it", async () => {
  // Every figure the clause ranks, because the route always sends all four: a payload missing one
  // is not a shape the wallet endpoint produces, and under the unread arm it would be read as an
  // amount nobody could read rather than as this shop's zero.
  serve({
    availableMinor: 27000,
    owedMinor: 0,
    heldMinor: 18000,
    pendingReleaseMinor: 0,
    awaitingRemittanceMinor: 0,
    withdrawnMinor: 0,
  });

  renderPage();

  await waitFor(() => expect(screen.getByText("270.00 EGP")).toBeTruthy());
  const clause = screen.getByText(/is on hold while we settle a case/);
  expect(clause.textContent).toContain("180.00 EGP");
  // The two figures and the shortfall sentence are untouched by the clause.
  expect(screen.queryByText(/short:/)).toBeNull();
});

it("says nothing extra when the grey reserved-refunds sentence already explains it", async () => {
  serve({ availableMinor: 27000, owedMinor: 0, refundReservedMinor: 18000 });

  renderPage();

  await waitFor(() => expect(screen.getByText(/is going back to buyers/)).toBeTruthy());
  expect(screen.queryByText(/is on hold while we settle a case/)).toBeNull();
  expect(screen.queryByText(/not released yet/)).toBeNull();
});

// The state the reviewer rendered and none of us had listed: reserved refunds and a hold at the
// same time. Hiding the clause left the hold unaccounted for - a seller who earned 380.00 sees
// 150.00, is told 180.00 is going back to buyers, and the other 50.00 appears nowhere - so the
// two amounts share one sentence instead. One paragraph, whichever shape it is in: a second
// paragraph of the same class about the same figure reads as a competing explanation.
it("names reserved refunds and a hold in one sentence when both are present", async () => {
  serve({ availableMinor: 22000, owedMinor: 0, refundReservedMinor: 18000, heldMinor: 5000 });

  renderPage();

  // A snapshot of the sentence is not a pin of the claim: it follows the code wherever the code goes,
  // including into a wrong statement. What this paragraph must say is the hedged half - the money CAN go
  // to the buyer, because three of the four decision outcomes do not send all of it there - so the
  // assertion is on the claim and its absence in the flat form.
  const paragraph = await screen.findByText(/is on hold for an open case on one of your orders\./);
  expect(paragraph.textContent).toContain("can go to the buyer");
  expect(paragraph.textContent).not.toMatch(/goes to the buyer/);
  expect(paragraph.textContent).toContain("180.00 EGP of your earnings is going back to buyers");
  expect(paragraph.textContent).toContain("Neither is part of the figure above.");
  // The standalone grey sentence is gone, and so is the clause: one explanation, not three.
  expect(screen.queryByText(/processing\. It is not part of the figure above\./)).toBeNull();
  expect(screen.queryByText(/is on hold while we settle a case/)).toBeNull();
});

it("names no bucket when every bucket is zero", async () => {
  serve({ availableMinor: 45000, owedMinor: 0 });

  renderPage();

  await waitFor(() => expect(screen.getByText("450.00 EGP")).toBeTruthy());
  expect(screen.queryByText(/is on hold while we settle a case/)).toBeNull();
  expect(screen.queryByText(/has already been paid out to you/)).toBeNull();
  expect(screen.queryByText(/not released yet/)).toBeNull();
});

// A shortfall and reserved refunds are two facts a seller needs at the same moment: the balance
// is short, and some of the earnings are on their way back to buyers. The reserved-refund branch
// is the else of `owedMinor > 0`, so before this the amount could not appear at all while there
// was a shortfall, and the screen said the category existed while naming nothing.
it("names the reserved refunds inside the shortfall sentence when nothing is held", async () => {
  serve({ availableMinor: 0, owedMinor: 20000, refundReservedMinor: 10000 });

  renderPage();

  await waitFor(() => expect(screen.getByText(/200\.00 EGP short/)).toBeTruthy());
  const shortfall = screen.getByText(/200\.00 EGP short/);
  // The figure, as its own clause, in the words the grey sentence already used for it.
  expect(shortfall.textContent).toContain(
    "100.00 EGP of your earnings is going back to buyers in refunds that have not finished processing",
  );
  // The tail has to match what the list below actually holds. A reserved refund is not a
  // movement, so "where it went" would point at a list that does not contain it.
  expect(shortfall.textContent).toContain("The movements below show the rest");
  expect(shortfall.textContent).not.toContain("The movements below show where it went");
  // One paragraph, not two: the grey sentence that would have said the same thing stays off.
  expect(screen.queryByText(/processing\. It is not part of the figure above\./)).toBeNull();
});

it("names the hold and the reserved refunds in the same sentence when both are there", async () => {
  serve({ availableMinor: 0, owedMinor: 20000, heldMinor: 5000, refundReservedMinor: 10000 });

  renderPage();

  await waitFor(() => expect(screen.getByText(/200\.00 EGP short/)).toBeTruthy());
  const shortfall = screen.getByText(/200\.00 EGP short/);
  expect(shortfall.textContent).toContain("50.00 EGP of your earnings is on hold while we settle a case");
  expect(shortfall.textContent).toContain(
    "100.00 EGP of your earnings is going back to buyers in refunds that have not finished processing",
  );
  expect(shortfall.textContent).toContain("The movements below show the rest");
});

it("names a hold that is larger than the shortfall, and the refunds, without slicing either", async () => {
  serve({ availableMinor: 0, owedMinor: 20000, heldMinor: 25000, refundReservedMinor: 10000 });

  renderPage();

  await waitFor(() => expect(screen.getByText(/200\.00 EGP short/)).toBeTruthy());
  const shortfall = screen.getByText(/200\.00 EGP short/);
  expect(shortfall.textContent).toContain("250.00 EGP of your earnings is on hold");
  expect(shortfall.textContent).toContain("100.00 EGP of your earnings is going back to buyers");
  // Both figures are absent from the list below, so the closing sentence has to account for both.
  // It used to account for the hold alone, and a seller who went looking for the 100.00 had been
  // told why for one number and not the other.
  expect(shortfall.textContent).toContain(
    "Neither the hold nor the refund money set aside for buyers is a movement, so neither is in the list below",
  );
  expect(shortfall.textContent).not.toContain("A hold is not a movement");
});

it("tells two equal exclusions apart when the hold and the refunds are the same figure", async () => {
  // 200.00 held and 200.00 reserved is a shape a seller can be in, and the sentence then printed
  // "200.00 EGP of your earnings is on hold ... and 200.00 EGP of your earnings is going back to
  // buyers", which on a skim is one number said twice. The second amount is now marked as its own
  // ("a further") so the seller can see there are two without adding anything up.
  serve({ availableMinor: 0, owedMinor: 40000, heldMinor: 20000, refundReservedMinor: 20000 });

  renderPage();

  await waitFor(() => expect(screen.getByText(/400\.00 EGP short/)).toBeTruthy());
  const shortfall = screen.getByText(/400\.00 EGP short/);
  expect(shortfall.textContent).toContain("200.00 EGP of your earnings is on hold while we settle a case");
  expect(shortfall.textContent).toContain(
    "and separately 200.00 EGP of your earnings is going back to buyers in refunds that have not finished processing",
  );
  expect(shortfall.textContent).toContain("The movements below show the rest");
});

it("says nothing about refunds when none are reserved, even with a shortfall", async () => {
  // A card that starts mentioning zero is worse than one that says nothing: with no reserved
  // refunds the sentence is exactly the one this page printed before.
  serve({ availableMinor: 0, owedMinor: 20000, heldMinor: 18000 }, [
    { type: "sale_reversal", direction: "debit", amountMinor: 2000, at: "2026-12-08T10:00:00.000Z" },
  ]);

  renderPage();

  await waitFor(() => expect(screen.getByText(/200\.00 EGP short/)).toBeTruthy());
  const shortfall = screen.getByText(/200\.00 EGP short/);
  expect(shortfall.textContent).toContain("180.00 EGP of your earnings is on hold while we settle a case");
  expect(shortfall.textContent).toContain("The movements below show the rest");
  expect(shortfall.textContent).not.toContain("A hold is not a movement");
  expect(shortfall.textContent).not.toContain("going back to buyers");
  // One explanation at a time: the amber sentence carries the hold, so neither grey sentence
  // that used to explain it may appear beside it.
  expect(screen.queryByText(/If the case goes your way, it stops being held/)).toBeNull();
  expect(screen.queryByText(/for an open case on one of your orders/)).toBeNull();
  // The 20.00 the hold does not explain is on the card.
  expect(screen.getByText("-20.00 EGP")).toBeTruthy();
});

// The shape the coupon-fee debit arrives in, and the one the first sentence was written for: a
// fee is not a different fact from a refund, so nothing here names a case or a hold.
it("blames what came off the balance, not a hold, when nothing is being held", async () => {
  serve({ availableMinor: 0, owedMinor: 20000, heldMinor: 0, reversedMinor: 20000 });

  renderPage();

  await waitFor(() => expect(screen.getByText(/200\.00 EGP short/)).toBeTruthy());
  const shortfall = screen.getByText(/200\.00 EGP short/);
  expect(shortfall.textContent).toContain("more has come off your balance than your orders have earned");
  expect(shortfall.textContent).toContain("The movements below show where it went");
  expect(shortfall.textContent).not.toMatch(/on hold/i);
});

// The hold is the whole shortfall, and it is not a ledger row: the card lists the credit while the
// page still refuses to pay it, so the sentence has to say why.
it("says a hold is not a movement when the hold is the whole shortfall", async () => {
  serve({ availableMinor: 0, owedMinor: 20000, heldMinor: 20000, pendingRequestMinor: 20000 });

  renderPage();

  await waitFor(() => expect(screen.getByText(/200\.00 EGP short/)).toBeTruthy());
  const shortfall = screen.getByText(/200\.00 EGP short/);
  expect(shortfall.textContent).toContain("A hold is not a movement, so it is not in the list below");
  expect(shortfall.textContent).not.toContain("The movements below show");
});

// The shape the branch's docstring argues from: a debit that landed after a freeze can leave the
// hold larger than the shortfall itself. The hold is its own figure, so the sentence has to print
// 250.00 here while the shortfall is 200.00 - a slice of the shortfall would print 200.00 twice.
it("states a hold larger than the shortfall as its own figure, not a slice of it", async () => {
  serve({ availableMinor: 0, owedMinor: 20000, heldMinor: 25000, pendingRequestMinor: 20000 });

  renderPage();

  await waitFor(() => expect(screen.getByText(/200\.00 EGP short/)).toBeTruthy());
  const shortfall = screen.getByText(/200\.00 EGP short/);
  expect(shortfall.textContent).toContain("250.00 EGP of your earnings is on hold while we settle a case");
  expect(shortfall.textContent).not.toContain("200.00 EGP of your earnings is on hold");
  expect(shortfall.textContent).not.toContain("The movements below show");
});

// The state the suppression is for: nothing that can receive money, whatever the balance. The
// picker says why, and a ceiling beside it would be a figure the seller cannot act on, over a
// control that cannot send it.
//
// The 0.00 case above differs from this one by destination, not by balance: it serves a live
// destination, so the ceiling prints there because there is somewhere for the money to go. An
// earlier cut suppressed the line only when the balance was above zero, which left a seller at
// 0.00 reading "choose where the money should go" over a picker that had nothing in it. That
// balance term is gone, so the two cases now separate on the destination alone.
it("quotes no ceiling when there is money to withdraw and nothing that can receive it", async () => {
  serve({ availableMinor: 45000, owedMinor: 0 });

  renderPage();

  await waitFor(() => expect(screen.getByText("450.00 EGP")).toBeTruthy());
  expect(screen.getByText("Add a payout destination first")).toBeTruthy();
  expect(screen.queryByText(/You can withdraw up to/)).toBeNull();
});

// The three shortfall sites used to state the buyer's half flatly, which is true only for a full refund:
// a no-refund or replacement decision sends nothing to the buyer, and a partial refund sends part. The
// hedge is the claim, so it is pinned as one - a snapshot of the sentence would follow the code into
// the flat form and pass.
describe("the shortfall sentence hedges the buyer's half", () => {
  it("says the money can go to the buyer, not that it does", async () => {
    serve({ availableMinor: 0, owedMinor: 5000, heldMinor: 5000 });

    renderPage();

    const sentence = await screen.findByText(/is on hold while we settle a case/);
    expect(sentence.textContent).toContain("can go to the buyer");
    expect(sentence.textContent).not.toMatch(/goes to the buyer/);
  });
});
