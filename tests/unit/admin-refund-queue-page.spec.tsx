/**
 * @jest-environment jsdom
 */
// The refunds queue's own screen, driven.
//
// tests/unit/admin-refund-queue.spec.ts proved this page by reading its source: that the title
// string was in the file, that "quiet: true" appeared within 200 characters of the URL, that the
// class list held overflow-x-auto, that the form's disabled condition was the one written in the
// page. Every one of those stayed green on a screen that drew the wrong thing - a title inside a
// comment, a class on an element that is never rendered, a disabled condition that no longer
// matches the button it was written for. The queue is the screen an admin decides refunds on, so
// each case here names the property the old case was protecting, and drives the page until that
// property either holds or the case fails.
//
// The two assertions that cannot be driven stay in the source spec with a why-line: jsdom computes
// no layout, so "the header stacks below md" and "the frame keeps the column shrinkable" have no
// rendered surface to assert on.
import React from "react";
import { render, screen, waitFor, cleanup, fireEvent, within } from "@testing-library/react";

const get = jest.fn();
const post = jest.fn();

jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: {
    get: (...args: any[]) => get(...args),
    post: (...args: any[]) => post(...args),
  },
}));

import RefundsNeedingAttentionPage from "../../apps/admin-ui/src/app/dashboard/refunds/page";
import { PROVIDER_REFUSED_REFUND_OPERATOR_LINE } from "@packages/utils/operator-refund-copy";

afterEach(cleanup);
beforeEach(() => jest.clearAllMocks());

const row = (over: Record<string, any> = {}) => ({
  id: "66f1a2b3c4d5e6f708091234",
  orderNumber: "ORD-1044",
  status: "Cancelled",
  paymentMethod: "COD",
  total: 251,
  refundStatus: "manual",
  refundNote: "transfer_reversal_failed",
  refundOwedMinor: 20000,
  refundAttempts: 2,
  refundLastAttemptAt: "2026-12-08T00:00:00.000Z",
  refundedMinor: 0,
  canSettle: true,
  settleKind: "pay_by_hand" as const,
  user: { id: "u1", name: "Nour", email: "nour@example.com" },
  shop: { id: "s1", name: "Cairo Crafts" },
  ...over,
});

const payload = (orders: any[]) => ({
  data: { success: true, orders, total: orders.length, totalPages: 1, currentPage: 1 },
});

const mount = async (orders: any[] = [row()]) => {
  get.mockResolvedValue(payload(orders));
  const view = render(React.createElement(RefundsNeedingAttentionPage));
  // The row has to be on screen before anything can be driven.
  await screen.findByText("ORD-1044");
  return view;
};

// The title the sidebar link carries. Property: the heading a person lands on names the job.
// Drive that reds it: change the <h1> to the old "Refunds needing a person" - the second
// assertion fails while the first still passes, which is why both are here.
it("is called Refunds to settle, and never by the name it replaced", async () => {
  await mount();
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Refunds to settle");
  expect(screen.queryByText(/Refunds needing a person/)).toBeNull();
});

// Property: the read is quiet, so the page's own box is the only thing that speaks when it fails.
// Drive: drop the requestOptions argument from the load call. The interceptor then toasts the 5xx
// on every retry and the page draws a second, stacked voice beside it.
it("reads with the quiet flag on the request itself", async () => {
  await mount();
  expect(get).toHaveBeenCalled();
  const [, options] = get.mock.calls[0];
  expect(options).toEqual({ requestOptions: { quiet: true } });
});

// Property: a wide row scrolls inside the card, not the document.
// Drive: take overflow-x-auto off the card that holds the table. The row then has no scrolling
// ancestor and the case fails.
it("gives the rows a scrolling ancestor inside the page", async () => {
  const { container } = await mount();
  const rowText = screen.getByText("ORD-1044");
  let node: HTMLElement | null = rowText;
  let scroller: HTMLElement | null = null;
  while (node && node !== container) {
    if (node.className && String(node.className).includes("overflow-x-auto")) {
      scroller = node;
      break;
    }
    node = node.parentElement;
  }
  expect(scroller).not.toBeNull();
  // And it is not the page root: a scroller on the root would move the heading and the pager
  // with the table, which is the defect the card was added for.
  expect(scroller).not.toBe(container.firstElementChild);
});

// Property: the form asks the question the row's own kind calls for, before the write.
// Drive: have the page pass a fixed status and kind into settleConfirmText, or swap the two
// branches in the helper - either way one of the two rows shows the other's question and the case
// fails on the sentence it must not contain.
// The figure cell names the order's cap only when there is a cap to name. On a row where nothing
// has gone back the two figures are the same number, and the queue printed "still owed 500.00 EGP
// of 500.00 EGP": the second figure is the first one again, on a row where the person has no
// decision to make about the distance between them. Drive: drop the condition and the row with
// nothing refunded prints "of 500.00 EGP" too, so both figures appear twice.
it("names the cap only when it is above what is still owed, and names the row's own envelope", async () => {
  await mount([
    // The first row keeps the harness's own order number, which is what mount waits for.
    // A 500.00 envelope with nothing settled: the two figures are the same number, so the second
    // one adds nothing a person can act on and is not printed.
    row({ id: "none-back", orderNumber: "ORD-1044", total: 500, refundOwedMinor: 50000, refundedMinor: 0 }),
    // The row that tells the two envelopes apart: a 500.00 order whose recorded envelope is 200.00,
    // with 50.00 of it back. The envelope rule prints "of 200.00"; the order's-total rule would
    // print "of 500.00", which promises 300.00 the settle route will never send. Without a row like
    // this the case passes under either rule, because both rows answer the same number.
    row({
      id: "part-back",
      orderNumber: "ORD-3002",
      total: 500,
      refundOwedMinor: 20000,
      refundSettledMinor: 5000,
      refundSettledBaseMinor: 0,
    }),
  ]);

  // Both rows still say what is owed.
  expect(screen.getByText("ORD-1044")).toBeTruthy();
  expect(screen.getByText("ORD-3002")).toBeTruthy();
  // The cap is printed once, and it is the envelope of the row that has a distance to show.
  expect(screen.getAllByText("of 200.00 EGP").length).toBe(1);
  expect(screen.queryByText("of 500.00 EGP")).toBeNull();
});

it("asks each row the question its own kind calls for", async () => {
  await mount([
    row({ id: "hand-1", orderNumber: "ORD-1044", settleKind: "pay_by_hand" }),
    row({ id: "prov-1", orderNumber: "ORD-2001", settleKind: "confirm_provider_first", paymentMethod: "Credit Card", refundStatus: "pending" }),
  ]);

  fireEvent.click(screen.getByRole("button", { name: "Record a hand payout" }));
  const hand = await screen.findByText(/Have you already refunded the buyer by hand\?/);
  expect(hand).toBeTruthy();
  expect(screen.queryByText(/Check it at the provider first/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

  fireEvent.click(screen.getByRole("button", { name: "Confirm, then record it" }));
  const provider = await screen.findByText(/Check it at the provider first/);
  expect(provider).toBeTruthy();
  // The wrong question on this row tells an admin to have done the one thing that is wrong here.
  expect(screen.queryByText(/Have you already refunded the buyer by hand\?/)).toBeNull();
});

// Property: the panel a row opens says what that row says about the provider check.
//
// The row's sentence follows `canConfirmProvider` and always did; the panel's did not, and on a cash
// row it promised "the system checks for a provider refund before it saves anything" over a route
// whose provider read sits inside `if (couldHaveProviderRefund)`. A cash row has no intent, so
// nothing is read and nothing can be refused. Drive: drop the flag from the panel's call and the
// second assertion fails while the first still passes, which is why both are here.
it("says what the row says about the provider check, on a row with no provider to ask", async () => {
  await mount([row({
    id: "person-cash-1",
    orderNumber: "ORD-1044",
    paymentMethod: "COD",
    refundStatus: "manual",
    refundOwedMinor: 5000,
    settleKind: "settle_person_priced",
    canSettle: true,
    canConfirmProvider: false,
  })]);

  fireEvent.click(screen.getByRole("button", { name: "Record the hand payout" }));
  // Scoped to the panel itself, not to the document: a document-wide match cannot tell the panel's
  // sentence from the row's, and the row is what the panel is supposed to agree with.
  const panel = within(await screen.findByTestId("refund-settle-panel"));
  expect(panel.getByText(/No provider check is available on this row\. Record it only if you have already paid the buyer by hand, with the reference that transfer carries; recording it marks the order refunded and takes the row off the queue\./)).toBeTruthy();
  // The row says it too, in the same words - one on the row, one in the panel it opened.
  expect(screen.getAllByText(/No provider check is available on this row/).length).toBe(2);
  // And nothing on this screen claims a guard the route does not run on this row.
  expect(screen.queryByText(/checks for a provider refund before it saves anything/)).toBeNull();
});

// The card row keeps the provider-check sentence, because there the route does read the provider:
// `canConfirmProvider` is the server's answer to whether this row has one to ask.
it("keeps the provider-check sentence on a person-priced card row, where the route reads it", async () => {
  await mount([row({
    id: "person-card-1",
    orderNumber: "ORD-1044",
    paymentMethod: "Credit Card",
    refundStatus: "manual",
    refundOwedMinor: 5000,
    settleKind: "settle_person_priced",
    canSettle: true,
    canConfirmProvider: true,
  })]);

  fireEvent.click(screen.getByRole("button", { name: "Record the hand payout" }));
  const panel = within(await screen.findByTestId("refund-settle-panel"));
  expect(panel.getByText(/Use "Check provider refund" first: it asks the provider and sends no money from here\. Then record here only a payout you have already made by hand, with the reference that transfer carries; recording it marks the order refunded and takes the row off the queue\./)).toBeTruthy();
  expect(panel.queryByText(/No provider check is available on this row/)).toBeNull();
});

// Property: on a stamped row the screen says the provider refused, and offers no check.
//
// The server withholds `canConfirmProvider` on the refusal stamp (#2660's refundProviderRefusedAt)
// and puts `PROVIDER_REFUSED_REFUND_OPERATOR_LINE` in `providerCheckNote`: one sentence for the
// stamp, because nothing on the row says whether the provider refused the check or the send, and
// the queue offers the hand payout on this row either way.
// This case mounts that row as the server builds it and pins the screen's side - no check control,
// and the note rendered as the row's reason. It mounts fixtures rather than driving the server, so it
// cannot pin the server's choice of sentence; that is `admin-refund-queue.spec.ts`, which drives the
// queue and mutates the arm.
it("says the provider refused, and offers no check on that row", async () => {
  // The queue's stamped row carries `PROVIDER_REFUSED_REFUND_OPERATOR_LINE`: it names both refusals
  // and sends the person to the provider's dashboard before any money moves. The sentence this case
  // used to inline was `REFUND_PROVIDER_SEND_REFUSED_NOTE`, deleted from `processRefund.ts` in this
  // cut - it claimed a send on a stamp that may mean a check, so pinning it here would have kept a
  // dead sentence green on a screen nothing can send it to.
  const sendRefusal = PROVIDER_REFUSED_REFUND_OPERATOR_LINE;
  await mount([row({
    id: "provider-refused-1",
    orderNumber: "ORD-1044",
    paymentMethod: "Credit Card",
    refundStatus: "manual",
    refundOwedMinor: 5000,
    canSettle: true,
    canConfirmProvider: false,
    providerCheckNote: sendRefusal,
    needsProviderCheck: true,
  })]);

  expect(screen.queryByRole("button", { name: "Check provider refund" })).toBeNull();
  // The reason is on the row rather than a control that vanished without saying why, and it is the
  // sentence the server sends for this row: the both-facts line, not the check's and not the dead
  // send claim.
  expect(screen.getAllByText(PROVIDER_REFUSED_REFUND_OPERATOR_LINE).length).toBeGreaterThan(0);
  expect(screen.queryByText(/The refund itself was refused/)).toBeNull();
  expect(screen.queryByText(/refused the refund-state check/)).toBeNull();
});

// Property: a flag the panel could not read gets its own sentence, and names no control.
//
// `canConfirmProvider` is `boolean | null` on the row, and the "Check provider refund" control
// renders only when the flag is truthy - so on a null row there is no check button on screen. Both
// other sentences would lie there: the provider sentence would name a button the row does not carry,
// and the no-check sentence would rule out a check nobody has ruled out, which is the direction that
// ends with an admin paying by hand on top of a refund already on its way. Drive: point the null arm
// at either of the other two sentences and this case fails while both cases above still pass.
it("gives a flag it could not read its own sentence, naming no control", async () => {
  await mount([row({
    id: "person-unknown-1",
    orderNumber: "ORD-1044",
    paymentMethod: "Credit Card",
    refundStatus: "manual",
    refundOwedMinor: 5000,
    settleKind: "settle_person_priced",
    canSettle: true,
    canConfirmProvider: null,
  })]);

  // The control the panel must not name is genuinely absent on this row.
  expect(screen.queryByRole("button", { name: "Check provider refund" })).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Record the hand payout" }));
  const panel = within(await screen.findByTestId("refund-settle-panel"));
  // The instruction that used to follow this sentence sent the reader to the provider's dashboard,
  // which an admin created through `addNewAdmin` cannot open. The sentence keeps the uncertainty
  // the arm is named for, says this screen cannot ask, and names where the answer lives - it does
  // not say the refund is with the provider, because that is the thing a check would establish.
  expect(panel.getByText(/We could not tell whether a provider check applies to this row\. This screen offers no way to ask; the provider's own records are where that question is answered\./)).toBeTruthy();
  expect(panel.queryByText(/check the provider's dashboard/)).toBeNull();
  expect(panel.queryByText(/The refund is with the provider/)).toBeNull();
  expect(panel.queryByText(/Use "Check provider refund" first/)).toBeNull();
  expect(panel.queryByText(/No provider check is available on this row/)).toBeNull();
});

// The shape between the two cases around it, and the one my gate broke: a card row that carries a
// figure AND a payment intent has both controls, so it can open the provider-only dialog, which
// renders no reference field - and a gate keyed on the row's figure disabled "Check provider" there
// with nothing on screen that could enable it. Measured on the rendered page at 1a633eb89:
// disabled=true, referenceField=absent. The route answers providerOnly before it reads a
// reference, so this arm never needed one. Drive: pass settleNeedsReference(row) on this arm too
// and the first assertion fails.
it("checks a priced card refund at the provider, and that arm needs no reference", async () => {
  await mount([row({
    paymentMethod: "Credit Card",
    refundStatus: "unverified",
    refundOwedMinor: 20000,
    settleKind: "confirm_provider_first",
    canSettle: true,
    canConfirmProvider: true,
    refundPriceMissing: false,
  })]);

  fireEvent.click(screen.getByRole("button", { name: "Check provider refund" }));
  const check = await screen.findByRole("button", { name: /^Check provider$/ });
  expect((check as HTMLButtonElement).disabled).toBe(false);
  expect(screen.queryByLabelText(/Transfer or receipt reference/)).toBeNull();

  post.mockResolvedValue({ data: { settled: true, providerRefund: true, amountMinor: 20000 } });
  fireEvent.click(check);
  await waitFor(() => expect(post).toHaveBeenCalledWith(
    "/order/api/admin-settle-refund/66f1a2b3c4d5e6f708091234",
    { providerOnly: true },
    { requestOptions: { quiet: true } },
  ));
});

// Row 1298's unverified shape. The queue lists a loss row so its close is reachable, and on an
// unverified row the route refuses that close without the acknowledgement ("Use 'Check provider
// refund'") - a control the screen does not render on a close row. The dialog sends the
// acknowledgement the person is told about, and this case pins both halves: the sentence on screen
// and the body on the wire.
it("records the loss on an unverified row with the acknowledgement its dialog names", async () => {
  await mount([row({
    paymentMethod: "Credit Card",
    refundStatus: "unverified",
    chargebackLostAt: "2026-12-19T10:00:00.000Z",
    chargebackLostMinor: 20000,
    chargebackLossMinor: 20000,
    canSettle: true,
    canConfirmProvider: false,
    settleKind: "close_chargeback_loss",
  })]);

  fireEvent.click(screen.getByRole("button", { name: "Record the loss and close" }));
  // What the acknowledgement means, said before the press rather than asserted silently.
  expect(
    await screen.findByText(/This row's refund was never confirmed, so recording the loss asks the payment provider/),
  ).toBeTruthy();

  post.mockResolvedValue({ data: { settled: true, closedAsChargebackLoss: true, chargebackLossMinor: 20000 } });
  fireEvent.click(screen.getByRole("button", { name: /^Record the loss$/ }));
  await waitFor(() => expect(post).toHaveBeenCalledWith(
    "/order/api/admin-settle-refund/66f1a2b3c4d5e6f708091234",
    { chargebackLossMinor: 20000, acknowledgeUnverified: true },
    { requestOptions: { quiet: true } },
  ));
});

it("checks an unpriced card refund at the provider without offering a hand payout", async () => {
  await mount([row({
    paymentMethod: "Credit Card",
    refundStatus: "pending",
    refundOwedMinor: null,
    settleKind: null,
    canSettle: false,
    canConfirmProvider: true,
    refundPriceMissing: true,
  })]);
  expect(screen.getByText(/If it did not send a refund, leave this order in the queue/)).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Record a hand payout" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Confirm, then record it" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Check provider refund" }));
  expect(screen.getByText(/No payout will be sent/)).toBeTruthy();
  expect(screen.queryByLabelText(/Transfer or receipt reference/)).toBeNull();
  post.mockResolvedValue({ data: { settled: true, providerRefund: true, amountMinor: 20000 } });
  fireEvent.click(screen.getByRole("button", { name: /^Check provider$/ }));
  await waitFor(() => expect(post).toHaveBeenCalledWith(
    "/order/api/admin-settle-refund/66f1a2b3c4d5e6f708091234",
    { providerOnly: true },
    { requestOptions: { quiet: true } },
  ));
});

// Property: a hand payout cannot be recorded without the reference the route requires, and the
// reference that is typed is the one that travels.
// Two drives, one per arm: (a) drop the disabled condition and the empty submit goes out, failing
// the "nothing was posted" assertion; (b) post a body without the reference and the body
// assertion fails.
it("refuses the click until a reference is typed, then sends it trimmed", async () => {
  await mount([row()]);

  fireEvent.click(screen.getByRole("button", { name: "Record a hand payout" }));
  const record = await screen.findByRole("button", { name: "Record it" });
  // The route refuses a hand payout with no reference, and this is the arm where a payout is
  // certainly recorded, so the button cannot be the way to send an empty one.
  expect((record as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(record);
  expect(post).not.toHaveBeenCalled();

  fireEvent.change(screen.getByLabelText(/Transfer or receipt reference/), {
    target: { value: "  vodafone-778812  " },
  });
  expect((screen.getByRole("button", { name: "Record it" }) as HTMLButtonElement).disabled).toBe(false);

  post.mockResolvedValue({ data: { settled: true, amountMinor: 20000 } });
  fireEvent.click(screen.getByRole("button", { name: "Record it" }));

  await waitFor(() => expect(post).toHaveBeenCalled());
  expect(post.mock.calls[0][0]).toBe("/order/api/admin-settle-refund/66f1a2b3c4d5e6f708091234");
  expect(post.mock.calls[0][1]).toEqual({ reference: "vodafone-778812" });
});

// The unverified row. The route refuses it with a sentence naming the queue's own control, so the
// control has to be on the row - and the acknowledgement it sends is the only thing that tells the
// route a person looked. Property: the row offers the confirm-first control, its question is the
// one nobody could answer rather than the kind's own, and the body that leaves carries the
// acknowledgement beside the reference.
// Drive: drop the acknowledgeUnverified spread from the settle body and the route refuses every
// press from this screen; give the row the kind's own sentence and it tells an admin the provider
// may already have sent a refund nobody has read.
// The reference is required where the route requires it, and the route requires it whenever the
// row still owes money - not only on the hand-payout kind. A confirm-first row that owes a figure
// used to open with "Record it" enabled and an empty field, so the only thing refusing the click
// was the route, one round trip later. Drive: put the gate back on `settleKind === "pay_by_hand"`
// and the first assertion below fails, because this row's kind is confirm_provider_first.
it("refuses the click on a confirm-first row that owes money until a reference is typed", async () => {
  await mount([
    row({
      id: "unverified-1",
      orderNumber: "ORD-1044",
      refundStatus: "unverified",
      settleKind: "confirm_provider_first",
      refundOwedMinor: 20000,
      refundedMinor: 0,
    }),
  ]);

  fireEvent.click(screen.getByRole("button", { name: "Confirm, then record it" }));
  const record = await screen.findByRole("button", { name: "Record it" });
  expect((record as HTMLButtonElement).disabled).toBe(true);

  fireEvent.change(screen.getByLabelText(/Transfer or receipt reference/), {
    target: { value: "bank-778812" },
  });
  expect((screen.getByRole("button", { name: "Record it" }) as HTMLButtonElement).disabled).toBe(false);
});

// The other half, so the case above is not "the button is always disabled": a row the screen has no
// figure for keeps the button live, because the route prices a row this screen cannot and the route
// is the guard. Drive: make the predicate disable on a null reading too and this case fails.
it("leaves the button live on a row the screen has no figure for", async () => {
  await mount([
    row({
      id: "no-figure",
      orderNumber: "ORD-1044",
      refundStatus: "manual",
      settleKind: "confirm_provider_first",
      refundOwedMinor: null,
      refundedMinor: 0,
    }),
  ]);

  fireEvent.click(screen.getByRole("button", { name: "Confirm, then record it" }));
  const record = await screen.findByRole("button", { name: "Record it" });
  expect((record as HTMLButtonElement).disabled).toBe(false);
});

it("sends the acknowledgement an unverified row needs, beside the reference", async () => {
  await mount([
    row({
      refundStatus: "unverified",
      paymentMethod: "Credit Card",
      settleKind: "confirm_provider_first" as const,
    }),
  ]);

  fireEvent.click(screen.getByRole("button", { name: "Confirm, then record it" }));
  const ask = await screen.findByText(/Nobody has been able to read this refund at the payment provider/);
  expect(ask).toBeTruthy();
  expect(screen.queryByText(/The provider may already have sent this refund/)).toBeNull();

  fireEvent.change(screen.getByLabelText(/Transfer or receipt reference/), {
    target: { value: "  vodafone-778812  " },
  });
  post.mockResolvedValue({ data: { settled: true, amountMinor: 20000 } });
  fireEvent.click(screen.getByRole("button", { name: "Record it" }));

  await waitFor(() => expect(post).toHaveBeenCalled());
  expect(post.mock.calls[0][1]).toEqual({
    reference: "vodafone-778812",
    acknowledgeUnverified: true,
  });
});

// Property: an unread queue is not an empty one. The count line says the figure is unknown.
// Drive: return the zero branch on the error arm - "0 refunds need a person" clears a queue that
// was never read.
it("says the count is not known when the queue could not be read", async () => {
  get.mockRejectedValue({ response: { data: { message: "The refund queue could not be read." } } });
  render(React.createElement(RefundsNeedingAttentionPage));

  const line = (await screen.findByText(/how many refunds need a person is not known/)).textContent ?? "";
  // No digit anywhere in it: a number here is a claim about a queue nobody read.
  expect(line).not.toMatch(/\d/);
  expect(screen.queryByText(/0 refunds need a person/)).toBeNull();
});

// Property: a failed settlement is not a failed read. It gets its own line, and the read's box
// stays empty because the rows on screen are still good.
// Drive: set the read's error state in the settle catch. The read box then claims the queue could
// not be read while every row is still on screen.
it("gives a failed settlement its own line, and leaves the read's box alone", async () => {
  await mount([row()]);
  post.mockRejectedValue({
    response: { data: { message: "The settlement was not recorded. Nothing was written; reload and try again." } },
  });

  fireEvent.click(screen.getByRole("button", { name: "Record a hand payout" }));
  fireEvent.change(screen.getByLabelText(/Transfer or receipt reference/), {
    target: { value: "vodafone-778812" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Record it" }));

  await screen.findByText(/The settlement was not recorded/);
  // The read is still good: the count keeps its figure, and the page does not start saying the
  // queue could not be read because one settlement failed. That is the damage the old case named
  // - the settle failure landing in the read's own state, which blanks the count and re-labels
  // every row as unread.
  const count = screen.getByText(/refunds? needs? a person/).textContent ?? "";
  expect(count).toMatch(/\d/);
  expect(count).not.toContain("not known");
  expect(screen.queryByText(/The refund queue could not be read/)).toBeNull();
  expect(screen.getByText("ORD-1044")).toBeTruthy();
});

// The case-owned row: the provider has sent the refund AND a person began a hand payout the case
// decided as the remainder. Two facts about one live obligation, and the row has one control - the
// one that opens the case. Printed as two sentences the pair pointed in opposite directions and the
// note's imperative ("Record where the money went") invited a control that is not on the row,
// because canSettle is false on these. Property: one sentence, naming both facts and the action the
// row actually offers, with no second imperative line.
const HAND_NOTE = "A hand refund was started and has not been finished. Record where the money went.";

it("says the provider sent it and the hand payout is unfinished in one sentence that names the case", async () => {
  get.mockResolvedValue(payload([
    row({
      orderNumber: "ORD-1123",
      refundStatus: "refunded",
      refundSettledMinor: 20000,
      refundOwedMinor: 0,
      settleThroughCase: true,
      canSettle: false,
      refundNote: HAND_NOTE,
    }),
  ]));
  render(React.createElement(RefundsNeedingAttentionPage));
  await screen.findByText("ORD-1123");

  const text = (document.body.textContent || "").replace(/\s+/g, " ");
  expect(text).toContain(
    "The payment provider has already sent the refund on this order, and the rest it still owes was decided by hand and has not been finished. Open the case to settle it.",
  );
  expect(screen.queryByText(/A hand refund was started and has not been finished/)).toBeNull();
  expect(text).not.toContain("Record where the money went");
});

// The same rule for the other sentence the row can carry twice: when the reason prints the provider
// fact, the note underneath it is either the same fact again or an instruction for a row that is not
// this one - "record where the money went" under "check the provider before paying anything".
it("withholds the note on a row whose reason already states the provider fact", async () => {
  get.mockResolvedValue(payload([
    row({
      orderNumber: "ORD-7001",
      refundStatus: "manual",
      refundSettledMinor: 0,
      refundOwedMinor: 20000,
      canSettle: true,
      providerCheckNote: PROVIDER_REFUSED_REFUND_OPERATOR_LINE,
      refundNote: HAND_NOTE,
    }),
  ]));
  render(React.createElement(RefundsNeedingAttentionPage));
  await screen.findByText("ORD-7001");

  expect(screen.getByText(PROVIDER_REFUSED_REFUND_OPERATOR_LINE)).toBeTruthy();
  expect(screen.queryByText(/Record where the money went/)).toBeNull();
});

// The control: the same note on a row whose money is still owed and whose case has not decided it.
// There the note IS the instruction, so a fix that suppressed it everywhere would pass the case
// above and be wrong here.
it("keeps the hand instruction on a manual_pending row that still owes money", async () => {
  get.mockResolvedValue(payload([
    row({
      orderNumber: "ORD-9001",
      refundStatus: "manual_pending",
      refundSettledMinor: 0,
      refundOwedMinor: 20000,
      settleThroughCase: false,
      canSettle: true,
      refundNote: HAND_NOTE,
    }),
  ]));
  render(React.createElement(RefundsNeedingAttentionPage));
  await screen.findByText("ORD-9001");

  expect(screen.getByText(/Record where the money went/)).toBeTruthy();
});

// Row 4311's refusal. Property: a row whose loss is recorded and which has no refund to send is
// listed and carries no control at all, because the control it used to carry answered 409.
// Drive: give the row `settleKind: "close_chargeback_loss"` again - the button named "Record the
// loss" appears and this case fails on its absence, while the row itself is still listed either way.
it("lists a row whose loss is recorded with no refund on it, and draws no control for it", async () => {
  const noActionReason =
    "The bank took this payment back and the loss is recorded on the order, so there is no refund to send and nothing left to do here. The row stays listed so the loss can be seen - no other queue shows it - and not because it is waiting on a person.";
  get.mockResolvedValue(payload([
    row({
      orderNumber: "ORD-1015",
      status: "Cancelled",
      refundStatus: null,
      refundNote: "No refund is owed: this payment was already returned to the buyer when the chargeback was lost.",
      refundOwedMinor: null,
      canSettle: false,
      settleKind: null,
      handPayoutBlockedLost: true,
      handPayoutBlocked: "The bank took this payment back.",
      noActionReason,
      chargebackLossMinor: null,
    }),
  ]));
  render(React.createElement(RefundsNeedingAttentionPage));
  await screen.findByText("ORD-1015");

  // The row is here, which is the arm's job.
  expect(screen.getByText("ORD-1015")).toBeTruthy();
  // And there is nothing to press: not the close, and not a payout either.
  expect(screen.queryByRole("button", { name: /Record the loss/i })).toBeNull();
  expect(screen.queryByRole("button", { name: /Settle|Send|Pay/i })).toBeNull();
  // The sentence is the row.
  expect(screen.getByText(noActionReason)).toBeTruthy();
  expect(screen.getByText("Loss recorded, nothing to refund")).toBeTruthy();
});

// Row 4328. Property: the row listed so a loss can be seen prints the loss, in the same amount slot
// every row beside it prints its figure in - and a row that recorded no loss prints no figure rather
// than a zero. Drive: drop the figure from the slot and the first assertion fails; drop the `loss > 0`
// guard and the second one fails on "0.00 EGP", which is the shape a person would read as a loss of
// nothing rather than as no loss recorded.
it("prints the loss the bank took on the row listed so the loss can be seen", async () => {
  const noActionReason =
    "The bank took this payment back and the loss is recorded on the order, so there is no refund to send and nothing left to do here. The row stays listed so the loss can be seen - no other queue shows it - and not because it is waiting on a person.";
  const lossRow = (over: Record<string, any>) =>
    row({
      status: "Cancelled",
      refundStatus: null,
      refundNote: "No refund is owed: this payment was already returned to the buyer when the chargeback was lost.",
      refundOwedMinor: null,
      canSettle: false,
      settleKind: null,
      handPayoutBlockedLost: true,
      handPayoutBlocked: "The bank took this payment back.",
      noActionReason,
      chargebackLossMinor: null,
      ...over,
    });

  get.mockResolvedValue(payload([lossRow({ orderNumber: "ORD-1015", chargebackLostMinor: 39000 })]));
  render(React.createElement(RefundsNeedingAttentionPage));
  await screen.findByText("ORD-1015");

  // The figure is on the row, in the slot the rows beside it use.
  expect(screen.getByText("390.00 EGP")).toBeTruthy();
  expect(screen.getByText("loss")).toBeTruthy();
  // And the phrase is still the explanation it was, not replaced by the number.
  expect(screen.getByText("Loss recorded, nothing to refund")).toBeTruthy();

  cleanup();

  // A row that recorded no loss prints no figure. A zero here would read as "the bank took nothing",
  // which is a different claim from "no loss was recorded".
  get.mockResolvedValue(payload([lossRow({ orderNumber: "ORD-1016", chargebackLostMinor: null })]));
  render(React.createElement(RefundsNeedingAttentionPage));
  await screen.findByText("ORD-1016");

  expect(screen.getByText("Loss recorded, nothing to refund")).toBeTruthy();
  expect(screen.queryByText("0.00 EGP")).toBeNull();
  expect(screen.queryByText("loss")).toBeNull();
});
