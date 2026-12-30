/**
 * @jest-environment jsdom
 */
// The panel's other two controls re-read the case after they land, and say so in
// their own comments: "a control that changes something and then looks the same as
// before is how a person presses twice". The payout click was the one that did not,
// so after it landed the reopen block was still the answer the server gave before
// the money was recorded - and on a case whose reopen became available when the
// payout closed it, the screen kept saying it could not be reopened.
//
// The second case is the reason the re-read cannot be allowed to speak for the
// write: the payout has already landed by then, so a failed refresh must not be
// reported as a payout that was not recorded.
import React from "react";
import { readFileSync } from "fs";
import { join } from "path";
import { render, screen, waitFor, cleanup, fireEvent } from "@testing-library/react";

jest.mock(
  "@/utils/format-currency",
  () => jest.requireActual("../../apps/admin-ui/src/utils/format-currency"),
  { virtual: true }
);
const getMock = jest.fn();
const postMock = jest.fn();
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: {
    get: (...args: any[]) => getMock(...args),
    post: (...args: any[]) => postMock(...args),
    put: jest.fn(),
  },
}));

import CaseRefundPanel from "../../apps/admin-ui/src/app/order/[id]/CaseRefundPanel";

afterEach(() => {
  cleanup();
  getMock.mockReset();
  postMock.mockReset();
});

const handCase = (extra: any = {}) => ({
  id: "case-1",
  refundStatus: "manual_pending",
  decisionAmountMinor: 125000,
  refundOwedMinor: 125000,
  decidedAt: "2026-12-09T06:00:00.000Z",
  ...extra,
});

const body = (caseRow: any, extra: any = {}) => ({
  data: { case: caseRow, refundSettledMinor: null, refundSettledBaseMinor: null, ...extra },
});

const payByHand = async () => {
  await waitFor(() => expect(screen.getByText("I paid this by hand")).toBeTruthy());
  fireEvent.change(screen.getByLabelText(/Transfer or receipt reference/), {
    target: { value: "TRX-9001" },
  });
  fireEvent.click(screen.getByText("I paid this by hand"));
  fireEvent.click(screen.getByText("Yes, record the payout"));
};

it("re-reads the case after the payout lands, so the controls that depend on its state are the server's current answer", async () => {
  getMock
    .mockResolvedValueOnce(
      body(handCase(), {
        reopen: {
          available: false,
          refusal: { code: "CASE_NOT_REOPENABLE", message: "A case that is manual_pending cannot be reopened." },
        },
      })
    )
    .mockResolvedValueOnce(
      body(handCase({ refundStatus: "manual_settled" }), { reopen: { available: true, refusal: null } })
    );
  postMock.mockResolvedValue({ data: {} });

  render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
  await waitFor(() => expect(screen.getByText(/cannot be reopened/)).toBeTruthy());
  await payByHand();

  await waitFor(() => expect(screen.getByText("Reopen this case")).toBeTruthy());
  expect(getMock).toHaveBeenCalledTimes(2);
  expect(screen.queryByText(/cannot be reopened/)).toBeNull();
});

it("still reports the payout as recorded when the re-read itself fails, and stops stating what it no longer knows", async () => {
  getMock
    .mockResolvedValueOnce(
      body(handCase(), {
        reopen: {
          available: false,
          refusal: { code: "CASE_NOT_REOPENABLE", message: "A case that is manual_pending cannot be reopened." },
        },
      })
    )
    .mockRejectedValueOnce(new Error("read failed"));
  postMock.mockResolvedValue({ data: {} });

  render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
  await waitFor(() => expect(screen.getByText(/cannot be reopened/)).toBeTruthy());
  await payByHand();

  // The payout landed, so its note stays.
  await waitFor(() => expect(screen.getByText(/Recorded\./)).toBeTruthy());
  expect(screen.queryByText(/The payout was not recorded/)).toBeNull();
  // The refusal was the answer before the write. With the re-read failed the panel no
  // longer knows it, so it must not say it: one line takes its place instead.
  const warning = await screen.findByText(/could not be re-read after the payout was recorded/);
  // The stale thing is the amount cell above this line, so the line has to point at it:
  // a warning that points away from the figure it warns about is worse than none on a
  // money screen. Asserting the direction is the whole point of the sentence.
  expect(warning.textContent).toMatch(/figures above may be out of date/);
  expect(warning.textContent).not.toMatch(/below/);
  expect(screen.queryByText(/cannot be reopened/)).toBeNull();
});

it("takes the settled figures from the re-read, not the ones the panel priced before the write", async () => {
  // The money half of the same defect. The amount cell is priced from the settled and
  // base figures, so a re-read that refreshed the case row but left those two behind
  // would show a figure the server no longer agrees with - on the panel whose whole job
  // is naming the amount a person is about to hand over.
  getMock
    .mockResolvedValueOnce(
      body(handCase(), { refundSettledMinor: 0, refundSettledBaseMinor: 0, reopen: { available: false, refusal: null } }),
    )
    .mockResolvedValueOnce(
      body(handCase({ refundStatus: "manual_settled" }), {
        refundSettledMinor: 125000,
        refundSettledBaseMinor: 0,
        // The settle route's own cod_settlement debit, which is what the re-read now carries. A
        // re-read that left this behind would name the order's word for money a person paid.
        handPayoutRecorded: true,
        reopen: { available: true, refusal: null },
      })
    );
  postMock.mockResolvedValue({ data: {} });

  render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
  await waitFor(() => expect(screen.getByText("1,250.00 EGP")).toBeTruthy());
  // The control is absent on the first read and present only after the payout, so the wait
  // below is about the re-read rather than about the fixture: a panel that ignored the fresh
  // answer would never show it.
  expect(screen.queryByText("Reopen this case")).toBeNull();
  await payByHand();

  // The fresh read's case row is what the state cell and the reopen block are built from,
  // so a re-read that refreshed nothing would leave both on the pre-write answer.
  // The reopen control only exists because the re-read said the case can be reopened, so it
  // is the surface that proves the fresh answer was taken. The state cell now pins the other half:
  // the ledger's word, which the re-read has to carry - it says "Refund paid by hand" because the
  // settle route wrote its debit, not "Refund issued" from the order's word.
  await waitFor(() => expect(screen.getByText("Reopen this case")).toBeTruthy());
  expect(screen.getByText("Refund paid by hand")).toBeTruthy();
  expect(screen.queryByText("Refund issued")).toBeNull();
  // And the cell names the refund the case settled, not a payout figure: once the money has
  // moved the question the cell answers changes from "how much do I hand over" to "what was
  // refunded", and the answer to the second is the decision.
  expect(screen.getByText("Refund amount")).toBeTruthy();
  expect(screen.getByText("1,250.00 EGP")).toBeTruthy();
  expect(screen.queryByText("No hand payout")).toBeNull();
});

it("prints the reference the payout was recorded with, on a row somebody reloaded", async () => {
  // A reload has no click behind it: the panel's only source is the row, and the reference is the
  // one thing tying the ledger row to a bank statement. This is the whole row of the defect - a
  // settled case that printed "paid by hand" and a figure, with nothing to check the figure against.
  getMock.mockResolvedValue(
    body(handCase({ refundStatus: "manual_settled" }), {
      refundSettledMinor: 125000,
      refundSettledBaseMinor: 0,
      handPayoutRecorded: true,
      handPayoutReference: "TRX-9001",
    }),
  );

  render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));

  await waitFor(() => expect(screen.getByText("Refund paid by hand")).toBeTruthy());
  expect(screen.getByText("TRX-9001")).toBeTruthy();
  expect(screen.getByText(/^Reference:/)).toBeTruthy();
});

it("says no reference was recorded when the payout's ledger row carries none", async () => {
  // A payout recorded before the settle route required a reference. Null is the ledger's answer, and
  // it prints as a sentence: an absent reference on a cash refund is a fact worth seeing, not a gap.
  getMock.mockResolvedValue(
    body(handCase({ refundStatus: "manual_settled" }), {
      refundSettledMinor: 125000,
      refundSettledBaseMinor: 0,
      handPayoutRecorded: true,
      handPayoutReference: null,
    }),
  );

  render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));

  await waitFor(() => expect(screen.getByText("Refund paid by hand")).toBeTruthy());
  expect(screen.getByText(/No transfer reference was recorded with this payout/)).toBeTruthy();
});

it("does not answer the reference question when the read did not carry one", async () => {
  // The third state, and the one a case can easily get wrong: a read that failed says nothing about
  // whether a reference exists, so it must not print the sentence about a payout that has none.
  getMock.mockResolvedValue(
    body(handCase({ refundStatus: "manual_settled" }), {
      refundSettledMinor: 125000,
      refundSettledBaseMinor: 0,
      handPayoutRecorded: true,
    }),
  );

  render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));

  await waitFor(() => expect(screen.getByText("Refund paid by hand")).toBeTruthy());
  expect(screen.getByText(/could not be read\. Reload to try again/)).toBeTruthy();
  expect(screen.queryByText(/No transfer reference was recorded/)).toBeNull();
});

it("takes the settled stamp from the re-read too, on a row that has no base figure", async () => {
  // A row written before the base existed is priced from its own stamps, and a settle that
  // lands after the decision makes it unprovable - which is what this case used to assert
  // here. It cannot any more, and the reason is the point: once the payout is recorded the
  // cell names the refund the case settled rather than a figure to pay, so the stamp no
  // longer decides what it says. The stamp still decides the pre-write price, which is the
  // state the click is offered in. `case-refund-figure-arrives` pins that single read there; the
  // bounded re-read it used to pin went with row 4261, because an unprovable payload is permanent
  // rather than early, so a later read never prices it.
  getMock
    .mockResolvedValueOnce(body(handCase(), { refundSettledMinor: 0, reopen: { available: false, refusal: null } }))
    .mockResolvedValueOnce(
      body(handCase({ refundStatus: "manual_settled" }), {
        refundSettledMinor: 0,
        refundSettledAt: "2026-12-10T01:00:00.000Z",
        reopen: { available: true, refusal: null },
      })
    );
  postMock.mockResolvedValue({ data: {} });

  render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
  await waitFor(() => expect(screen.getByText("1,250.00 EGP")).toBeTruthy());
  // The control is absent on the first read and present only after the payout, so the wait
  // below is about the re-read rather than about the fixture: a panel that ignored the fresh
  // answer would never show it.
  expect(screen.queryByText("Reopen this case")).toBeNull();
  await payByHand();

  await waitFor(() => expect(screen.getByText("Reopen this case")).toBeTruthy());
  expect(screen.getByText("Refund amount")).toBeTruthy();
  expect(screen.getByText("1,250.00 EGP")).toBeTruthy();
  expect(screen.queryByText("Unprovable")).toBeNull();
});

it("states the route's refusal once, in the route's own words", async () => {
  // The panel used to prefix the route's message with "Cannot be reopened." - and the message
  // already says it, so one line carried the same refusal twice. Matched on the whole sentence
  // rather than on the phrase: a panel that adds a prefix fails the exact match, and the count
  // below is what names the fault when it does.
  const message = "A case that is manual_pending cannot be reopened.";
  getMock.mockResolvedValue(
    body(handCase(), { reopen: { available: false, refusal: { code: "CASE_NOT_REOPENABLE", message } } })
  );

  render(React.createElement(CaseRefundPanel, { orderId: "o1", orderRef: "Order #000001" }));
  const refusal = await screen.findByText(message);
  expect(refusal.textContent).toBe(message);
  expect((refusal.textContent ?? "").match(/cannot be reopened/gi) ?? []).toHaveLength(1);
});

it("does not pre-announce the refusal in the paragraph above it", () => {
  // The third copy on the legacy arm. It is inside a sentence this fixture cannot reach without
  // a whole legacy payload, and the fault is the words themselves rather than the branch, so it
  // is pinned where it lives: the source.
  const source = readFileSync(
    join(__dirname, "../../apps/admin-ui/src/app/order/[id]/CaseRefundPanel.tsx"),
    "utf8"
  );
  expect(source).not.toContain("The case cannot be reopened either");
});
