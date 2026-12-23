/**
 * @jest-environment jsdom
 */
// The buyer's case screen (row 831).
//
// Nothing in the buyer's app read the case endpoints before this page, so a
// buyer whose refund needed a case had no screen to open one from and no screen
// to see it on. What this pins is the words: each state says only what the state
// machine does. A case state offers exactly one thing, the note field, and only
// where the route accepts a note - open, awaiting the seller, and decided with the
// money still in play. On a closed case the field is absent rather than explaining
// itself, because the route refuses there.
import { render, screen, cleanup, waitFor, fireEvent } from "@testing-library/react";

jest.mock("next/navigation", () => ({
  useParams: () => ({ orderId: "64b7f0f0f0f0f0f0f0f0f0f0" }),
}));
jest.mock("next/link", () => ({
  __esModule: true,
  default: ({ href, children, ...rest }: any) => (
    <a href={typeof href === "string" ? href : "#"} {...rest}>
      {children}
    </a>
  ),
}));
jest.mock("react-hot-toast", () => ({
  __esModule: true,
  default: { success: jest.fn(), error: jest.fn() },
  toast: { success: jest.fn(), error: jest.fn() },
}));

const getMock = jest.fn();
const postMock = jest.fn();
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...args: any[]) => getMock(...args), post: (...args: any[]) => postMock(...args) },
}));

import CasePage from "../../apps/user-ui/src/app/(routes)/order/[orderId]/case/page";
import { CASE_CLOSED_NEXT_MOVE } from "../../packages/utils/case-note";
import { refundLineFor } from "@packages/utils/refund-copy";

const ORDER_ID = "64b7f0f0f0f0f0f0f0f0f0f0";

// The one control a case state may carry. A button that offered a decision, a reopen or a
// refund would be a promise this screen cannot keep, so the assertion names the button that
// exists rather than counting that none does.
const expectOnlyTheNoteButton = () => {
  const buttons = screen.queryAllByRole("button");
  expect(buttons).toHaveLength(1);
  expect(buttons[0].textContent).toBe("Add to case");
};

const ASK = {
  helpRequest: { id: "h1", createdAt: "2026-12-01T10:00:00Z" },
  openCase: null,
  canOpenCase: false,
  reason: "locked",
  unlockAt: "2026-12-03T10:00:00Z",
  // The sentence is the server's, written beside the reason in case-rules.ts.
  reasonSentence:
    "A case opens 48 hours after you first message the seller, or once the parcel was due.",
};

// One payload per test: the ask read answers first, and the case read only when
// that payload says a case exists.
// The fourth argument is the case route's own answer about who paid, and it rides the response root
// beside `case` because that is where the route puts it. A fixture that wrote it inside the case
// object agreed with a page that read it there and disagreed with the wire (row 2653).
const serve = (ask: any, orderCase?: any, order?: any, handPayoutRecorded?: boolean) => {
  getMock.mockImplementation((url: string) => {
    if (String(url).includes("/get-order-details/")) return Promise.resolve({ data: { order: order ?? null } });
    if (String(url).includes("/help-request/")) return Promise.resolve({ data: ask });
    if (String(url).includes("/cases/"))
      return Promise.resolve({
        data: { case: orderCase, ...(handPayoutRecorded === undefined ? {} : { handPayoutRecorded }) },
      });
    return Promise.reject(new Error(`unexpected read ${url}`));
  });
};

beforeEach(() => jest.clearAllMocks());
afterEach(cleanup);

it("says nothing about cases to a buyer who has not asked", async () => {
  serve({ helpRequest: null, openCase: null, canOpenCase: false, reason: "no_help_request", unlockAt: null });

  render(<CasePage />);

  await waitFor(() => expect(screen.getByText("You have not asked the seller about this order.")).toBeTruthy());
  expect(screen.queryByRole("button")).toBeNull();
});

it("prints the ask date while the window is still running, and no case button", async () => {
  serve(ASK);

  render(<CasePage />);

  await waitFor(() =>
    expect(screen.getByText(/You asked the seller about this order on/)).toBeTruthy()
  );
  expect(screen.getByText(/You can open a case on/)).toBeTruthy();
  expect(screen.queryByRole("button")).toBeNull();
});

it("offers the case once the seller's window has passed, and posts to the case route", async () => {
  serve({ ...ASK, canOpenCase: true, reason: null });
  postMock.mockResolvedValue({ data: { case: { id: "c1", status: "awaiting_seller" } } });

  render(<CasePage />);

  fireEvent.click(await screen.findByRole("button", { name: /open a case/i }));

  await waitFor(() =>
    expect(postMock).toHaveBeenCalledWith("/order/api/cases", { orderId: ORDER_ID, photos: [] })
  );
});

const caseState = (status: string) => ({ ...ASK, openCase: { id: "c1", status }, canOpenCase: false, reason: "case_already_open" });

// The upload goes up before the case exists, and the route gives the files back when it
// does not create one. A page that kept showing them would be holding handles to files
// that are gone, and the next open would store a path to a deleted file.
it("drops the attached photos when the open is refused, because the route gave them back", async () => {
  serve({
    ...ASK,
    canOpenCase: true,
    reason: null,
    helpRequest: { id: "h1", createdAt: "2026-12-01T10:00:00Z", type: "damaged" },
  });
  postMock
    .mockResolvedValueOnce({ data: { photos: [{ fileId: "f1", path: "/case_photos/p1.webp" }] } })
    .mockRejectedValueOnce(
      Object.assign(new Error("refused"), {
        response: { status: 409, data: { message: "This order already has a case open." } },
      }),
    );

  render(<CasePage />);

  const input = (await screen.findByLabelText(/A photo of the item/i)) as HTMLInputElement;
  fireEvent.change(input, {
    target: { files: [new File(["x"], "p1.png", { type: "image/png" })] },
  });

  // The photo is on the screen, which is what makes the next assertion mean anything.
  await waitFor(() => expect(screen.getByAltText("What you attached")).toBeTruthy());

  fireEvent.click(screen.getByRole("button", { name: /open a case/i }));

  await waitFor(() => expect(screen.queryByAltText("What you attached")).toBeNull());
  expect(screen.getByText("Add at least one photo before you open the case.")).toBeTruthy();
});

// One request for the whole batch. Uploading one file per request put the mid-loop
// failure in the browser, where the files already stored could not be given back.
it("uploads a batch of photos in one request, and shows each one it stored", async () => {
  serve({
    ...ASK,
    canOpenCase: true,
    reason: null,
    helpRequest: { id: "h1", createdAt: "2026-12-01T10:00:00Z", type: "damaged" },
  });
  postMock.mockResolvedValueOnce({
    data: {
      photos: [
        { fileId: "f1", path: "/case_photos/p1.webp" },
        { fileId: "f2", path: "/case_photos/p2.webp" },
      ],
    },
  });

  render(<CasePage />);

  const input = (await screen.findByLabelText(/A photo of the item/i)) as HTMLInputElement;
  fireEvent.change(input, {
    target: {
      files: [
        new File(["x"], "p1.png", { type: "image/png" }),
        new File(["y"], "p2.png", { type: "image/png" }),
      ],
    },
  });

  await waitFor(() => expect(screen.getAllByAltText("What you attached")).toHaveLength(2));
  const uploadCalls = postMock.mock.calls.filter(([url]) => String(url).includes("/cases/photos"));
  expect(uploadCalls).toHaveLength(1);
  expect(uploadCalls[0][1].files).toHaveLength(2);
});

it("shows no photo when the batch was refused, because the route stored none", async () => {
  serve({
    ...ASK,
    canOpenCase: true,
    reason: null,
    helpRequest: { id: "h1", createdAt: "2026-12-01T10:00:00Z", type: "damaged" },
  });
  postMock.mockRejectedValueOnce(
    Object.assign(new Error("refused"), {
      response: { status: 400, data: { message: "That file is not an image." } },
    }),
  );

  render(<CasePage />);

  const input = (await screen.findByLabelText(/A photo of the item/i)) as HTMLInputElement;
  fireEvent.change(input, {
    target: { files: [new File(["x"], "p1.png", { type: "image/png" })] },
  });

  await waitFor(() => expect(postMock).toHaveBeenCalled());
  expect(screen.queryByAltText("What you attached")).toBeNull();
  expect(screen.getByText("Add at least one photo before you open the case.")).toBeTruthy();
});

it("says the seller has 48 hours to decide while the case waits on them", async () => {
  serve(caseState("awaiting_seller"), { id: "c1", status: "awaiting_seller", openedAt: "2026-12-03T10:00:00Z" });

  render(<CasePage />);

  await waitFor(() =>
    expect(
      screen.getByText(
        "We have asked the seller for an answer. They have 48 hours to decide, and anything they say in the conversation is a question, not their answer."
      )
    ).toBeTruthy()
  );
  expectOnlyTheNoteButton();
});

it("says an admin looks before anything is decided while the case is open", async () => {
  serve(caseState("open"), { id: "c1", status: "open", openedAt: "2026-12-03T10:00:00Z" });

  render(<CasePage />);

  await waitFor(() =>
    expect(
      screen.getByText("Your case is open. An admin will look at it before anything is decided.")
    ).toBeTruthy()
  );
  expectOnlyTheNoteButton();
});

it("says a decided case has been decided, and promises nothing about money", async () => {
  serve(caseState("decided"), { id: "c1", status: "decided", openedAt: "2026-12-03T10:00:00Z" });

  render(<CasePage />);

  await waitFor(() => expect(screen.getByText("Your case has been decided.")).toBeTruthy());
  // No amount, no refund promise, no window: the decision screen says what happened.
  expect(screen.queryByText(/refund/i)).toBeNull();
  // Decided is still a state a note may be added in - the money has not settled, so what the
  // buyer knows can still change an outcome - and the button is the note's, not a decision's.
  expectOnlyTheNoteButton();
});

it("says only an admin can reopen a closed case", async () => {
  // The outcome is part of the fixture rather than absent: a decided case ends closed, and the
  // closed state carries the outcome with it. A closed row with no outcome is a different row -
  // a duplicate closed by the collapse - and it is the case below this one.
  serve(caseState("closed"), {
    id: "c1",
    status: "closed",
    openedAt: "2026-12-03T10:00:00Z",
    decisionOutcome: "full_refund",
  });

  render(<CasePage />);

  // A decided case ends closed, so the closed state carries the outcome too - and, since row 3768,
  // the next move as well: the rule names the admin who can reopen it and the sentence that follows
  // says where a buyer reaches one. The whole string, so a page that kept the rule and dropped the
  // move reds here as well as in `closed-case-says-where-to-go.spec.tsx`.
  await waitFor(() =>
    expect(
      screen.getByText(
        "Your case has been decided. The decision is a full refund of this order. This case is closed. " +
          "Only an admin can reopen it. " +
          CASE_CLOSED_NEXT_MOVE
      )
    ).toBeTruthy()
  );
  // The note field is absent rather than disabled: the route refuses a note on a closed case,
  // and a box that accepts words nobody will read is worse than no box.
  expect(screen.queryByRole("button")).toBeNull();
  expect(screen.queryByLabelText("Add something to this case")).toBeNull();
});

it("says nothing was decided when a closed case carries no outcome", async () => {
  // The row a duplicate close writes (scripts/lib/open-case-duplicate-close.js): closed, no
  // decision, and the reason on the row. It used to inherit "Your case has been decided." from the
  // default arm, which is a sentence about a decision nobody made, on a buyer's money page.
  serve(caseState("closed"), {
    id: "c1",
    status: "closed",
    openedAt: "2026-12-03T10:00:00Z",
    closeReason: "duplicate",
  });

  render(<CasePage />);

  await waitFor(() =>
    expect(
      screen.getByText(
        "This case was closed as a duplicate of another case on this order. Nothing was decided here. " +
          "Only an admin can reopen it. " +
          CASE_CLOSED_NEXT_MOVE
      )
    ).toBeTruthy()
  );
  expect(screen.queryByText(/Your case has been decided/)).toBeNull();
});

it("asserts no decision when a closed case carries no outcome and no reason", async () => {
  // An older row, or a deployment serving before the column exists: the neutral arm, which is true
  // of every closed row, rather than the duplicate arm that asserts what the record does not hold.
  serve(caseState("closed"), { id: "c1", status: "closed", openedAt: "2026-12-03T10:00:00Z" });

  render(<CasePage />);

  await waitFor(() =>
    expect(
      screen.getByText("This case is closed. Only an admin can reopen it. " + CASE_CLOSED_NEXT_MOVE)
    ).toBeTruthy()
  );
  expect(screen.queryByText(/Your case has been decided/)).toBeNull();
  expect(screen.queryByText(/duplicate/)).toBeNull();
});

it("names the decision, without an amount or a date", async () => {
  serve(caseState("decided"), {
    id: "c1",
    status: "decided",
    decisionOutcome: "partial_refund",
    openedAt: "2026-12-03T10:00:00Z",
  });

  render(<CasePage />);

  await waitFor(() =>
    expect(
      screen.getByText("Your case has been decided. The decision is a partial refund of this order.")
    ).toBeTruthy()
  );
  expect(screen.queryByText(/EGP|days|window/i)).toBeNull();
});

it("says why a case cannot open, without sending the buyer to a support route that does not exist", async () => {
  serve({
    ...ASK,
    reason: "no_estimate",
    unlockAt: null,
    reasonSentence:
      "This order has no delivery date yet, so a case for a parcel that never arrived cannot open.",
  });

  render(<CasePage />);

  await waitFor(() =>
    expect(
      screen.getByText(
        "This order has no delivery date yet, so a case for a parcel that never arrived cannot open."
      )
    ).toBeTruthy()
  );
  expect(screen.queryByText(/support/i)).toBeNull();
  expect(screen.queryByRole("button")).toBeNull();
});

it("says the seller answered, and when, without inventing a link", async () => {
  serve({
    ...ASK,
    helpRequest: { ...ASK.helpRequest, sellerFirstReplyAt: "2026-12-02T09:00:00Z" },
  });

  render(<CasePage />);

  await waitFor(() =>
    expect(screen.getByText(/The seller answered on 2 Dec 2026\./)).toBeTruthy()
  );
});

it("finds a decided case the open-case read cannot see, and names the outcome", async () => {
  // The route's openCase only matches open and awaiting_seller, so a decided case
  // arrives as a request with caseOpenedAt set. Before this, the page rendered the
  // waiting copy and the outcome sentences never appeared in the normal path.
  serve(
    {
      helpRequest: { id: "h1", createdAt: "2026-12-01T10:00:00Z", caseOpenedAt: "2026-12-03T10:00:00Z" },
      openCase: null,
      canOpenCase: false,
      reason: "case_already_open",
      unlockAt: null,
      reasonSentence: "This order already has a case open.",
    },
    { id: "c1", status: "decided", decisionOutcome: "full_refund", openedAt: "2026-12-03T10:00:00Z" }
  );

  render(<CasePage />);

  await waitFor(() =>
    expect(
      screen.getByText("Your case has been decided. The decision is a full refund of this order.")
    ).toBeTruthy()
  );
  expect(screen.queryByText(/already has a case open/)).toBeNull();
});

it("says where the money stands, in the order page's own words, and prints the amount only once it settled", async () => {
  serve(
    caseState("decided"),
    {
      id: "c1",
      status: "decided",
      decisionOutcome: "partial_refund",
      decisionAmountMinor: 5000,
      decidedAt: "2026-12-04T10:00:00Z",
      openedAt: "2026-12-03T10:00:00Z",
    },
    { status: "Paid", paymentMethod: "Credit Card", refundStatus: "refunded" }
  );

  render(<CasePage />);

  // The sentence, from the builder rather than retyped here: the page renders
  // refundLine(refundState), which is refundLineFor, so a reword moves this with it
  // and a real change in what the page says still shows up.
  // The line renders as "Refund: <sentence>", so the match is on the sentence inside
  // it, built from the builder rather than retyped here: a reword moves this with it,
  // and a real change in what the page says still shows up.
  const refundSentencePattern = new RegExp(
    refundLineFor("refunded").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  );
  await waitFor(() => expect(screen.getByText(refundSentencePattern)).toBeTruthy());
  // The amount is part of the decision, so it is named whether or not the money
  // has moved; the refund line is what says where the money stands.
  expect(
    screen.getByText("Your case has been decided. The decision is a partial refund of 50.00 EGP.")
  ).toBeTruthy();
  expect(screen.getByText(/Decided on 4 Dec 2026\./)).toBeTruthy();
});

it("names the money state without a number while the refund has not settled", async () => {
  serve(
    caseState("decided"),
    {
      id: "c1",
      status: "decided",
      decisionOutcome: "partial_refund",
      decisionAmountMinor: 5000,
      openedAt: "2026-12-03T10:00:00Z",
    },
    { status: "Paid", paymentMethod: "Credit Card", refundStatus: "pending" }
  );

  render(<CasePage />);

  await waitFor(() => expect(screen.getByText(/Refund:/)).toBeTruthy());
  // The awarded amount is still printed, because the decision awarded it; what is
  // not claimed is that the money moved.
  expect(
    screen.getByText("Your case has been decided. The decision is a partial refund of 50.00 EGP.")
  ).toBeTruthy();
  expect(screen.queryByText(/The decision refunded/)).toBeNull();
});

it("prints the shared manual-refund sentence on the case page", async () => {
  serve(
    caseState("decided"),
    {
      id: "c1",
      status: "decided",
      decisionOutcome: "full_refund",
      refundStatus: "manual",
      openedAt: "2026-12-03T10:00:00Z",
    },
    { status: "Paid", paymentMethod: "Credit Card", refundStatus: "manual" }
  );

  render(<CasePage />);

  await waitFor(() =>
    expect(screen.getByText("Refund: The money is still owed to you. Our team pays these back by hand rather than through your payment method.")).toBeTruthy()
  );
});

// The window, on the screen one tap from the order page. `manual_pending` means a person owes the
// money, and both windows fold to `refund_pending`, so the case page printed the provider sentence -
// "We have not been able to confirm this refund yet..." - for a card buyer whose refund is being paid
// back by hand. The order page stopped doing that in #1904; this screen is the other half.
it("prints the hand sentence for a card order in the hand-paid window, not the provider one", async () => {
  serve(
    caseState("decided"),
    {
      id: "c1",
      status: "decided",
      decisionOutcome: "full_refund",
      refundStatus: "manual_pending",
      openedAt: "2026-12-03T10:00:00Z",
    },
    // The row says a person owes it while the fold says a refund is in flight. `refundStatusOf` reads
    // the log first, so this is the shape that answered "pending" and printed the provider sentence.
    {
      status: "Paid",
      paymentMethod: "Credit Card",
      refundStatus: "manual_pending",
      state: { moneyState: "refund_pending" },
    }
  );

  render(<CasePage />);

  await waitFor(() =>
    expect(
      screen.getByText(`Refund: ${refundLineFor("manual_pending")}`)
    ).toBeTruthy()
  );
  // And not the provider sentence, which is what a method-blind read of the fold produced.
  expect(screen.queryByText(new RegExp(refundLineFor("pending").slice(0, 40)))).toBeNull();
});

// The other hand window, on the same screen: the case says a person paid it back. Before this the row
// fell through `refundStatusOf`, which does not voice `manual_settled` from the column, and a card buyer
// whose money had come back by hand read no refund line at all.
it("prints the settled hand sentence for a card order the ledger records as paid back by hand", async () => {
  serve(
    caseState("decided"),
    {
      id: "c1",
      status: "decided",
      decisionOutcome: "full_refund",
      refundStatus: "manual_settled",
      openedAt: "2026-12-03T10:00:00Z",
    },
    // The order carries no refund status at all: the case row is the only place the payout is
    // described, and `refundStatusOf` voices `manual_settled` only from the column.
    { status: "Paid", paymentMethod: "Credit Card", refundStatus: null },
    true
  );

  render(<CasePage />);

  await waitFor(() =>
    expect(screen.getByText(`Refund: ${refundLineFor("manual_settled")}`)).toBeTruthy()
  );
});

// The state that was the lie (row 2617): a card order whose case reads `manual_settled` with no
// settle-route debit behind it. Three writers set that state and two pay nobody - the lost-chargeback
// close and the provider-paid close - so this page told a buyer "It has been paid back by our team"
// about money nobody on the team had sent. Both answers that are not `true` refuse the claim: a `false`
// is the ledger's no, and an absent flag is a lookup that did not answer.
it.each([
  ["no hand payout recorded", { handPayoutRecorded: false }],
  ["a lookup that did not answer", {}],
])("names no payer for a settled case with %s", async (_label, extra) => {
  serve(
    caseState("decided"),
    {
      id: "c1",
      status: "decided",
      decisionOutcome: "full_refund",
      decidedAt: "2026-12-03T10:00:00Z",
      refundStatus: "manual_settled",
      openedAt: "2026-12-03T10:00:00Z",
    },
    // No refund status on the order either: the case row is the only place the payout would be
    // described, so nothing else on the page can put a sentence about the money in front of the buyer.
    { status: "Paid", paymentMethod: "Credit Card", refundStatus: null },
    (extra as any).handPayoutRecorded
  );

  render(<CasePage />);

  await waitFor(() => expect(screen.getByText(/Decided on 3 Dec 2026\./)).toBeTruthy());
  expect(screen.queryByText(/Refund:/)).toBeNull();
  expect(screen.queryByText(/paid back by our team/i)).toBeNull();
});

// The control: a card refund the provider is still working on keeps the provider sentence, so the fix
// is a window and not a replacement of every card sentence on the page.
it("keeps the provider sentence for a card order outside the hand-paid window", async () => {
  serve(
    caseState("decided"),
    {
      id: "c1",
      status: "decided",
      decisionOutcome: "full_refund",
      refundStatus: "pending",
      openedAt: "2026-12-03T10:00:00Z",
    },
    { status: "Paid", paymentMethod: "Credit Card", refundStatus: "pending" }
  );

  render(<CasePage />);

  await waitFor(() =>
    expect(screen.getByText(`Refund: ${refundLineFor("pending")}`)).toBeTruthy()
  );
  expect(screen.queryByText(`Refund: ${refundLineFor("manual_pending")}`)).toBeNull();
});

it("reads the case row's own refund status for a cash order, and walks all four", async () => {
  // refundStatusOf answers null for a cash order, so the order says nothing about
  // the money and the case row is the only place it is described. The case row
  // says manual_pending, manual_settled, refunded or failed - the first two are
  // states the order's refundStatus can never hold - so a page that reads the
  // order's three words prints nothing for a cash buyer, and a refund the team has
  // already paid by hand reads exactly like one it has not touched.
  const expected: Array<[string, string]> = [
    [
      "manual_pending",
      "You will still be refunded; our team has been told and will review it. We will arrange the refund with you.",
    ],
    ["manual_settled", "Our team has paid this refund to you."],
    ["refunded", "Our team has paid this refund to you."],
    [
      "failed",
      "You will still be refunded; our team has been told and will review it. We will arrange the refund with you.",
    ],
  ];

  for (const [status, sentence] of expected) {
    serve(
      caseState("decided"),
      {
        id: "c1",
        status: "decided",
        decisionOutcome: "full_refund",
        decidedAt: "2026-12-04T10:00:00Z",
        refundStatus: status,
        openedAt: "2026-12-03T10:00:00Z",
      },
      // A cash order carries no refund status of its own.
      { status: "Cancelled", paymentMethod: "Cash on Delivery", refundStatus: null },
      // The ledger records a person paying it, which is what the cash map's `manual_settled` line
      // needs: the page asks the same question for a cash order as for a card one.
      true
    );

    render(<CasePage />);

    await waitFor(() => expect(screen.getByText(`Refund: ${sentence}`)).toBeTruthy());
    // The card voice must not reach a cash order: nothing here went through a
    // provider and nothing appears on a statement.
    expect(screen.queryByText(/statement/)).toBeNull();
    expect(screen.queryByText(/payment method/)).toBeNull();
    cleanup();
  }
});

// The same rule on the cash arm: a case that reads `manual_settled` with no hand payout behind it
// prints no paid sentence, and the order's own row answers instead - here with nothing.
it("prints no paid sentence for a cash case that settled with no hand payout behind it", async () => {
  serve(
    caseState("decided"),
    {
      id: "c1",
      status: "decided",
      decisionOutcome: "full_refund",
      decidedAt: "2026-12-04T10:00:00Z",
      refundStatus: "manual_settled",
      openedAt: "2026-12-03T10:00:00Z",
    },
    { status: "Cancelled", paymentMethod: "Cash on Delivery", refundStatus: null },
    false
  );

  render(<CasePage />);

  await waitFor(() => expect(screen.getByText(/Decided on 4 Dec 2026\./)).toBeTruthy());
  expect(screen.queryByText(/Our team has paid this refund to you/i)).toBeNull();
  expect(screen.queryByText(/Refund:/)).toBeNull();
});

it("says nothing about the money when a cash case row has no refund status of its own", async () => {
  serve(
    caseState("decided"),
    {
      id: "c1",
      status: "decided",
      decisionOutcome: "full_refund",
      decidedAt: "2026-12-04T10:00:00Z",
      refundStatus: null,
      openedAt: "2026-12-03T10:00:00Z",
    },
    { status: "Cancelled", paymentMethod: "Cash on Delivery", refundStatus: null }
  );

  render(<CasePage />);

  await waitFor(() => expect(screen.getByText(/Decided on 4 Dec 2026\./)).toBeTruthy());
  // No state, no sentence: the page does not guess where the money is.
  expect(screen.queryByText(/Refund:/)).toBeNull();
});

// A buyer holding the order could not see when their case window closes: the case page
// said when a case unlocks and never when the window shuts.
// The date is the server's closesAt, computed by the rule that refuses the case, so the
// page cannot print one date while the gate applies another. It appears in the states
// where the date is still the buyer's to act on, and as a sentence once it has passed.
// Relative, the way the countdown spec does it: a hardcoded date turns these red on its own
// anniversary for a reason that has nothing to do with the code. The instants are the shape
// the rule answers with - the end of a Cairo day - and the page prints them in UTC.
const DAY_MS = 24 * 60 * 60 * 1000;
const CLOSES = new Date(Date.now() + 10 * DAY_MS).toISOString().replace(/T.*/, "T21:59:59.999Z");
const CLOSED_ON = new Date(Date.now() - 30 * DAY_MS).toISOString().replace(/T.*/, "T21:59:59.999Z");
// The page formats in the buyer's zone, so the expectation does too.
const printed = (iso: string) =>
  new Date(iso).toLocaleDateString("en-GB", {
    timeZone: "Africa/Cairo",
    day: "numeric",
    month: "short",
    year: "numeric",
  });

it("prints the last day the window is open beside the day it unlocks", async () => {
  serve({ ...ASK, closesAt: CLOSES });

  render(<CasePage />);

  await waitFor(() => expect(screen.getByText("You can open a case on 3 Dec 2026.")).toBeTruthy());
  expect(screen.getByText(`The last day to open one is ${printed(CLOSES)}.`)).toBeTruthy();
});

it("prints the last day when the case can be opened now", async () => {
  serve({ ...ASK, canOpenCase: true, reason: null, unlockAt: null, closesAt: CLOSES });

  render(<CasePage />);

  await waitFor(() =>
    expect(screen.getByText(`The last day to open one is ${printed(CLOSES)}.`)).toBeTruthy()
  );
});

it("says the day the window closed, in a sentence, once it has passed", async () => {
  serve({
    ...ASK,
    reason: "past_window",
    unlockAt: null,
    reasonSentence: "The window for opening a case on this order has closed.",
    closesAt: CLOSED_ON,
  });

  render(<CasePage />);

  await waitFor(() =>
    expect(screen.getByText("The window for opening a case on this order has closed.")).toBeTruthy()
  );
  expect(screen.getByText(`The last day to open one was ${printed(CLOSED_ON)}.`)).toBeTruthy();
  expect(screen.queryByRole("button")).toBeNull();
});

it("states the deadline before the buyer has asked, because it is already running", async () => {
  serve({
    helpRequest: null,
    openCase: null,
    canOpenCase: false,
    reason: "no_help_request",
    unlockAt: null,
    closesAt: CLOSES,
  });

  render(<CasePage />);

  await waitFor(() =>
    expect(screen.getByText(`A case can be opened until ${printed(CLOSES)}.`)).toBeTruthy()
  );
});

it("prints the deadline to a buyer whose parcel the carrier still holds", async () => {
  // The state the line exists for: the window runs down while the buyer waits on the
  // carrier, so the date prints there too. No refusal is excluded by hand - the rule
  // answers a date whenever one can be counted from, and the page prints it.
  serve({
    ...ASK,
    reason: "in_transit",
    unlockAt: null,
    reasonSentence: "The carrier still has this parcel, so a case cannot open yet.",
    closesAt: CLOSES,
  });

  render(<CasePage />);

  await waitFor(() =>
    expect(
      screen.getByText("The carrier still has this parcel, so a case cannot open yet.")
    ).toBeTruthy()
  );
  expect(screen.getByText(`The last day to open one is ${printed(CLOSES)}.`)).toBeTruthy();
});

it("prints no date when the rule has none to give", async () => {
  // closesAt is null exactly when nothing can be counted from (no estimate, no arrival),
  // and then there is no sentence to print: the page does not invent one.
  serve({ ...ASK, closesAt: null });

  render(<CasePage />);

  await waitFor(() => expect(screen.getByText(/You can open a case on/)).toBeTruthy());
  expect(screen.queryByText(/last day to open/i)).toBeNull();
  expect(screen.queryByText(/can be opened until/i)).toBeNull();
});

it("says the deadline in the past tense before the ask, once it has passed", async () => {
  serve({
    helpRequest: null,
    openCase: null,
    canOpenCase: false,
    reason: "no_help_request",
    unlockAt: null,
    closesAt: CLOSED_ON,
  });

  render(<CasePage />);

  await waitFor(() =>
    expect(screen.getByText(`A case could be opened until ${printed(CLOSED_ON)}.`)).toBeTruthy()
  );
});

it("names the buyer's day, not the UTC day, on an instant that straddles midnight", async () => {
  // The reviewer's cap case: an order created 2026-01-01T23:30Z caps at 2026-06-30T23:30Z,
  // which is 1 July at 02:30 in Cairo. Formatted in UTC the page said 30 June while the
  // window was still open, and a buyer in Cairo gave up the day they still had.
  serve({
    ...ASK,
    reason: "past_refund_limit",
    unlockAt: null,
    reasonSentence:
      "This order is past the 180 days in which a refund can be paid, so a case on it could not end in one.",
    closesAt: "2026-06-30T23:30:00Z",
  });

  render(<CasePage />);

  await waitFor(() =>
    expect(screen.getByText("The last day to open one was 1 Jul 2026.")).toBeTruthy()
  );
  expect(screen.queryByText(/30 Jun 2026/)).toBeNull();
});

it("names the buyer's day for the unlock date too, which is not day-normalized either", async () => {
  // An unlock at 22:30Z is half past midnight in Cairo, so the day the buyer can act on is
  // the next one. The formatter is shared, so this had to move with the deadline.
  serve({ ...ASK, unlockAt: "2026-12-03T22:30:00Z" });

  render(<CasePage />);

  await waitFor(() =>
    expect(screen.getByText("You can open a case on 4 Dec 2026.")).toBeTruthy()
  );
});

it("names the 180-day limit when the order has no date to count a window from", async () => {
  // An order the seller never gave an estimate for and never delivered: the window answers
  // null on purpose, and the only clock left is the limit the gate refuses on. The page used
  // to print nothing here, so the buyer was told no deadline at all while one was running.
  serve({
    ...ASK,
    reason: "locked",
    closesAt: null,
    refundLimitAt: "2026-06-30T00:00:00Z",
  });
  render(<CasePage />);

  await waitFor(() =>
    expect(screen.getByText(/A case (can|could) be opened until/)).toBeTruthy(),
  );
  // The deadline wording itself, not only the absence of the old sentence: the date and the
  // rule it comes from are the point of this line, and a case asserting only that the old
  // phrase is gone would pass on a page that printed nothing at all.
  // "could", not "can": the fixture's date is 2026-06-30 and the clock is past it, so the
  // sentence is the closed form. Asserting the open form here would pass only until the date
  // the fixture names goes by, which it already has.
  const sentence = screen.getByText(/A case (can|could) be opened until/).textContent ?? "";
  expect(sentence).toContain("180 days after you ordered");
  // The date itself, in the page's own words: a sentence with no date in it would pass the
  // two assertions above while telling the buyer nothing about when the limit is.
  expect(sentence).toMatch(/A case (can|could) be opened until \d{1,2} \w{3} \d{4}, 180 days after you ordered\./);
  // And no claim about the delivery date: the server nulls closesAt both for a spent window
  // and for one it cannot count, so the sentence that used to assert the second on both is
  // gone from this screen.
  expect(screen.queryByText(/no delivery date to count a window from/)).toBeNull();
  // And never the window's sentence, which would name a date the rule did not compute.
  expect(screen.queryByText(/last day to open one/)).toBeNull();
});
