/**
 * @jest-environment jsdom
 */
// An approved request on a rail we no longer pay is a request nobody can settle, and until
// this the queue said nothing about it: `stripe_connect` was retired on 8 Dec 2026, a new
// request on it is refused, and an existing row is read by nothing - not the decide path,
// not the seller's list, not the pay path, not the notifications. The row waited at
// approved with no rail behind it.
//
// Two things are asserted: the row carries the marker, and the queue offers a way to the
// rows themselves, because the failure this exists for is a row nobody scrolls to.
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(""),
  usePathname: () => "/dashboard/withdrawals",
}));

jest.mock("react-hot-toast", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

import React from "react";
import { render, waitFor, cleanup, screen, within, fireEvent } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";
import AdminWithdrawalsPage from "../../apps/admin-ui/src/app/dashboard/withdrawals/page";

const http = axiosInstance as any;

const row = (over: Record<string, any> = {}) => ({
  id: "wr_1",
  amountMinor: 150000,
  currency: "EGP",
  methodType: "stripe_connect",
  methodMasked: "acct_••••1",
  status: "approved",
  requestedAt: "2026-12-01T06:00:00Z",
  decidedAt: "2026-12-02T09:00:00Z",
  shopName: "Zagazig Paper Co",
  sellerName: "Omar Fathy",
  holderName: "Omar Fathy",
  destinationVerifiedStatus: "verified",
  availableMinor: 300000,
  owedMinor: 0,
  settlementExpectation: "working_days",
  ...over,
});

const serve = (withdrawals: any[], retiredRail: any = { count: withdrawals.length, types: ["stripe_connect"] }) => {
  http.get.mockImplementation(() =>
    Promise.resolve({ data: { success: true, withdrawals, retiredRail } }),
  );
};

const renderPage = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    React.createElement(QueryClientProvider, { client }, React.createElement(AdminWithdrawalsPage)),
  );
};

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

it("marks a request whose rail has been retired", async () => {
  serve([row()]);
  renderPage();
  await waitFor(() => expect(screen.getByText("Zagazig Paper Co")).toBeTruthy());

  const tr = screen.getByText("Zagazig Paper Co").closest("tr") as HTMLElement;
  expect(within(tr).getByText("Rail retired")).toBeTruthy();
});

it("does not mark a request on a rail we still pay", async () => {
  serve([row({ methodType: "bank_card" })], { count: 0, types: ["stripe_connect"] });
  renderPage();
  await waitFor(() => expect(screen.getByText("Zagazig Paper Co")).toBeTruthy());

  const tr = screen.getByText("Zagazig Paper Co").closest("tr") as HTMLElement;
  expect(within(tr).queryByText("Rail retired")).toBeNull();
  // And with nothing on a retired rail there is no banner to read either.
  expect(screen.queryByText(/rail we no longer pay/)).toBeNull();
});

it("counts them over the whole queue, not over the page", async () => {
  // The page shows one row; the queue holds three. A count read off the page would say one,
  // and the two an admin cannot see are exactly the ones this is for.
  serve([row()], { count: 3, types: ["stripe_connect"] });
  renderPage();
  await waitFor(() =>
    expect(screen.getByText(/These 3 requests are on Stripe Connect, which we no longer pay. None of them can go through their rail at all. No payout here is sent automatically for any destination. Use the actions on each request. If you pay an approved request outside Bingo, record the payment reference here./)).toBeTruthy(),
  );
});

it("tells the admin what to do outside Bingo, once a request is approved", async () => {
  // The banner used to end by telling an admin to settle every row it counted by hand and
  // record the reference, which is not something a row still waiting for a decision can do.
  // The outside-payment sentence is scoped to an approved request instead, and every row the
  // count covers is told that the row's own actions are where it moves.
  serve([row()], { count: 1, types: ["stripe_connect"] });
  renderPage();
  await waitFor(() => expect(screen.getByText(/This request is on Stripe Connect, which we no longer pay. It cannot go through its rail at all. No payout here is sent automatically for any destination. Use the actions on each request. If you pay an approved request outside Bingo, record the payment reference here./)).toBeTruthy());
  // What the sentence claims matters as much as what it offers. Every clause is checkable
  // against the tree: the rail refuses the row, no payout leaves this system on its own for
  // any destination, and the row's own actions are where it moves. The universal claim is
  // the one the copy before that got wrong, giving the retired rail as the reason for
  // something true of every rail, which read backwards as a live rail paying itself.
  expect(screen.getByText(/This request is on Stripe Connect, which we no longer pay. It cannot go through its rail at all. No payout here is sent automatically for any destination. Use the actions on each request. If you pay an approved request outside Bingo, record the payment reference here./)).toBeTruthy();
  expect(screen.getByText(/No payout here is sent automatically for any destination/)).toBeTruthy();
  expect(screen.getByText(/It cannot go through its rail at all/)).toBeTruthy();
  // And the control that does it is still there.
  const tr = screen.getByText("Zagazig Paper Co").closest("tr") as HTMLElement;
  expect(within(tr).getByText("Mark paid")).toBeTruthy();
});

it("says one sentence over a count that mixes a pending row and an approved one", async () => {
  // The banner is driven by the count alone - `status in [pending, approved]` over the whole
  // queue - and nothing splits by status. So one pending row and one approved row is one
  // render of one sentence, and that sentence has to be true of both. It names no control for
  // exactly that reason: the pending row offers Approve and Decline, the approved one offers
  // Mark paid and Payout failed, and `decline` accepts only pending.
  serve(
    [
      row({ id: "wr_1", status: "approved" }),
      row({ id: "wr_2", shopName: "Bilbeis Linen", status: "pending", decidedAt: null }),
    ],
    { count: 2, types: ["stripe_connect"] },
  );
  renderPage();
  await waitFor(() => expect(screen.getByText(/These 2 requests are on Stripe Connect, which we no longer pay. None of them can go through their rail at all. No payout here is sent automatically for any destination. Use the actions on each request. If you pay an approved request outside Bingo, record the payment reference here./)).toBeTruthy());

  const approved = screen.getByText("Zagazig Paper Co").closest("tr") as HTMLElement;
  expect(within(approved).getByText("Mark paid")).toBeTruthy();
  expect(within(approved).getByText("Payout failed")).toBeTruthy();
  expect(within(approved).queryByText("Decline")).toBeNull();
  expect(within(approved).queryByText("Approve")).toBeNull();

  const pending = screen.getByText("Bilbeis Linen").closest("tr") as HTMLElement;
  expect(within(pending).getByText("Approve")).toBeTruthy();
  expect(within(pending).getByText("Decline")).toBeTruthy();
  expect(within(pending).queryByText("Mark paid")).toBeNull();
  expect(within(pending).queryByText("Payout failed")).toBeNull();
});

it("names no control on an approved row that row does not have", async () => {
  // An approved row is the one this banner exists for, and it has no Decline at all.
  serve([row({ id: "wr_1", status: "approved" })], { count: 1, types: ["stripe_connect"] });
  renderPage();
  await waitFor(() => expect(screen.getByText(/This request is on Stripe Connect, which we no longer pay. It cannot go through its rail at all. No payout here is sent automatically for any destination. Use the actions on each request. If you pay an approved request outside Bingo, record the payment reference here./)).toBeTruthy());

  const approved = screen.getByText("Zagazig Paper Co").closest("tr") as HTMLElement;
  expect(within(approved).getByText("Mark paid")).toBeTruthy();
  expect(within(approved).getByText("Payout failed")).toBeTruthy();
  expect(within(approved).queryByText("Decline")).toBeNull();
});

it("says the same thing about a request nobody has decided yet", async () => {
  // The count is `status in [pending, approved]` on a retired rail, so the rows it counts
  // include one still waiting for a decision. The sentence must not claim an approval nobody
  // gave - and it must not send a pending row to a payment it cannot make: the row offers
  // Approve and Decline, and Pay is defined from approved. The outside-payment sentence says
  // "an approved request" for exactly that reason, and "the actions on each request" is true
  // of both rows.
  serve([row({ status: "pending", decidedAt: null })], { count: 1, types: ["stripe_connect"] });
  renderPage();
  await waitFor(() =>
    expect(
      screen.getByText(
        /This request is on Stripe Connect, which we no longer pay. It cannot go through its rail at all. No payout here is sent automatically for any destination. Use the actions on each request. If you pay an approved request outside Bingo, record the payment reference here./,
      ),
    ).toBeTruthy(),
  );

  const tr = screen.getByText("Zagazig Paper Co").closest("tr") as HTMLElement;
  expect(within(tr).getByText("Approve")).toBeTruthy();
  expect(within(tr).getByText("Decline")).toBeTruthy();
  expect(within(tr).queryByText("Mark paid")).toBeNull();
  expect(within(tr).queryByText("Payout failed")).toBeNull();
});

it("names the rail the way a person reads it, never the stored value", async () => {
  // `stripe_connect` is the database's name. An admin reads "Stripe Connect", in the banner
  // and in the tooltip on the marker, because a raw enum on the screen that releases money
  // is the kind of thing that makes a product look unfinished.
  serve([row()], { count: 1, types: ["stripe_connect"] });
  renderPage();
  await waitFor(() => expect(screen.getByText(/This request is on Stripe Connect, which we no longer pay. It cannot go through its rail at all. No payout here is sent automatically for any destination. Use the actions on each request. If you pay an approved request outside Bingo, record the payment reference here./)).toBeTruthy());

  // Never the stored value: "stripe_connect" is the database's name for the rail.
  expect(screen.queryByText(/stripe_connect/)).toBeNull();

  const marker = screen.getByText("Rail retired");
  expect(marker.getAttribute("title")).toBe(
    "Stripe Connect is retired, so this payout cannot go through it. It has to be paid by hand.",
  );
});

it("keeps the empty sentence for the one state that reads it", async () => {
  // The zero branch is reachable, so it keeps its copy: the banner appears with rows, the
  // admin presses the way in, and the rows settle before the filtered read comes back. That
  // is the only screen that reads the empty sentence, and it needs it - an empty list with no
  // explanation reads as a broken filter.
  serve([row()], { count: 1, types: ["stripe_connect"] });
  renderPage();
  await waitFor(() => expect(screen.getByText(/This request is on Stripe Connect/)).toBeTruthy());

  serve([], { count: 0, types: ["stripe_connect"] });
  fireEvent.click(screen.getByText("Show only those rows"));
  await waitFor(() =>
    expect(screen.getByText("No request is waiting on a retired rail now.")).toBeTruthy(),
  );
});

it("asks the server for just those rows when the admin presses the way in", async () => {
  serve([row()], { count: 1, types: ["stripe_connect"] });
  renderPage();
  await waitFor(() => expect(screen.getByText(/This request is on Stripe Connect, which we no longer pay. It cannot go through its rail at all. No payout here is sent automatically for any destination. Use the actions on each request. If you pay an approved request outside Bingo, record the payment reference here./)).toBeTruthy());

  fireEvent.click(screen.getByText("Show only those rows"));
  await waitFor(() =>
    expect(
      http.get.mock.calls.some((call: any[]) =>
        String(call[0]).includes("/order/api/admin/seller-withdrawals?rail=retired"),
      ),
    ).toBe(true),
  );
  await waitFor(() => expect(screen.getByText("Show the whole queue")).toBeTruthy());
});

// The record half. A rail retired under an approved request cannot have sent the money, so a
// pay there records a hand transfer, and the reference alone would print exactly like a rail
// settlement. The sentence is required on that rail and nowhere else, and it travels with the
// decision: the server keeps it in decisionNote, and the settled line prints it.
it("asks how the money moved before it records a hand settlement, and sends the sentence", async () => {
  http.post.mockResolvedValue({ data: { success: true } });
  serve([row()]);
  renderPage();
  await waitFor(() => expect(screen.getByText("Zagazig Paper Co")).toBeTruthy());
  const tr = screen.getByText("Zagazig Paper Co").closest("tr") as HTMLElement;
  fireEvent.click(within(tr).getByRole("button", { name: /mark paid/i }));

  fireEvent.change(await screen.findByPlaceholderText("0.00"), { target: { value: "1500" } });
  // The field is named for what the reference now is: a hand transfer's, not the rail's.
  fireEvent.change(screen.getByLabelText(/hand transfer's reference/), {
    target: { value: "HAND-8821" },
  });

  // And the dialog's own opening sentence is not the one that is wrong about this row: no rail
  // paid it, so it cannot ask for the rail's figure or its transaction id.
  expect(document.body.textContent).not.toMatch(/what the rail actually paid/i);
  expect(document.body.textContent).not.toMatch(/its own transaction id/i);
  expect(screen.getByText("The hand transfer's reference")).toBeTruthy();

  const record = screen.getByRole("button", { name: "Record" }) as HTMLButtonElement;
  expect(record.disabled).toBe(true);
  // A disabled button with no reason is a form that will not tell the operator what it wants.
  // The dialog says the sentence is required and why, in its own voice.
  expect(document.body.textContent).toMatch(
    /Required: this destination's rail was retired, so the record has to say how the money actually moved\./,
  );

  fireEvent.change(screen.getByLabelText(/How the money moved/), {
    target: { value: "Paid by hand from the ops account." },
  });
  await waitFor(() =>
    expect((screen.getByRole("button", { name: "Record" }) as HTMLButtonElement).disabled).toBe(
      false,
    ),
  );
  fireEvent.click(screen.getByRole("button", { name: "Record" }));

  await waitFor(() => expect(http.post).toHaveBeenCalled());
  const body = http.post.mock.calls[0][1];
  expect(body).toMatchObject({
    action: "pay",
    settledMinor: 150000,
    payoutReference: "HAND-8821",
    note: "Paid by hand from the ops account.",
  });
});

it("does not ask a rail that still pays to explain itself", async () => {
  http.post.mockResolvedValue({ data: { success: true } });
  serve([row({ methodType: "bank_card" })], { count: 0, types: ["stripe_connect"] });
  renderPage();
  await waitFor(() => expect(screen.getByText("Zagazig Paper Co")).toBeTruthy());
  const tr = screen.getByText("Zagazig Paper Co").closest("tr") as HTMLElement;
  fireEvent.click(within(tr).getByRole("button", { name: /mark paid/i }));

  fireEvent.change(await screen.findByPlaceholderText("0.00"), { target: { value: "1500" } });
  fireEvent.change(screen.getByLabelText("The rail's transaction id"), {
    target: { value: "TRX-8891" },
  });
  // No sentence, and Record is available: a rail that paid needs its reference, not an
  // explanation, and demanding one here would be a form asking for something already known.
  await waitFor(() =>
    expect((screen.getByRole("button", { name: "Record" }) as HTMLButtonElement).disabled).toBe(
      false,
    ),
  );
  fireEvent.click(screen.getByRole("button", { name: "Record" }));
  await waitFor(() => expect(http.post).toHaveBeenCalled());
  expect(http.post.mock.calls[0][1]).not.toHaveProperty("note");
});
