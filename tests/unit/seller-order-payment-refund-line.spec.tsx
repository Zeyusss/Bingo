/**
 * @jest-environment jsdom
 */
// What the seller's order page says about the money (row 1222).
//
// The page printed the database status as its payment verdict and the gross
// total as the amount, so a refunded order read "Payment Status: Paid" and
// "Total Paid: 500.00 EGP" with nothing saying 150.00 came back. Colour was the
// only thing that told a refunded order from a paid one, which is a money fact
// carried in a hue: a screen reader heard "Paid" either way.
//
// Every case below asserts the words, and the two refund cases assert the three
// numbers, because the defect was two answers to two questions on one screen:
// "was I paid" and "what was this order worth". The arithmetic is not the page's
// own - it is `netRevenueOf`, the same function the dashboards use - so a test
// that pins the numbers here also pins the page to the dashboards.
import { render, screen, cleanup } from "@testing-library/react";

jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "64b7f0f0f0f0f0f0f0f0f0f0" }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn(), replace: jest.fn() }),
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
jest.mock("@packages/utils/currency", () => ({
  formatEgp: (value: number) => `${value.toFixed(2)} EGP`,
}));

const sellerGetMock = jest.fn();
jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...args: any[]) => sellerGetMock(...args), put: jest.fn() },
}));

import { deriveOrderState, type StoredOrderEvent } from "@packages/utils/order-state";
import SellerOrderPage from "../../apps/seller-ui/src/app/(routes)/order/[id]/page";

const order = (extra: any = {}) => ({
  id: "64b7f0f0f0f0f0f0f0f0f0f0",
  status: "Paid",
  deliveryStatus: "Delivered",
  total: 500,
  discountAmount: 0,
  paymentMethod: "Credit Card",
  createdAt: "2026-12-01T10:00:00Z",
  items: [],
  ...extra,
});

const renderWith = async (row: any) => {
  sellerGetMock.mockResolvedValue({ data: { order: row } });
  render(<SellerOrderPage />);
  await screen.findByRole("heading", { name: "Order Items" });
};

afterEach(() => {
  cleanup();
  sellerGetMock.mockReset();
});

it("says a fully refunded order was refunded, not paid", async () => {
  await renderWith(order({ refundStatus: "refunded", refundedMinor: 50000, refundSettledMinor: 50000 }));

  // The words, not the colour: this is what a screen reader gets.
  expect(screen.getByText("Refunded in full")).toBeTruthy();
  expect(screen.queryByText("Paid")).toBeNull();
  // It was paid, and the money came back: the total line still says so, or an
  // operator reading two orders sees the same 500 under two names.
  expect(screen.getByText("Total Paid:")).toBeTruthy();
  expect(screen.queryByText("Order total:")).toBeNull();
  // A completed refund is over, not an alarm.
  const label = screen.getByText("Refunded in full");
  expect(String(label.className).split(/\s+/)).toContain("text-gray-700");
  expect(label.className).not.toContain("green");
  expect(label.className).not.toContain("yellow");
  expect(screen.getByText("Refunded:")).toBeTruthy();
  // The gross and the amount given back are the same number on a full refund:
  // two lines, both right, and the net says what is left.
  const figures = screen.getAllByText("500.00 EGP");
  expect(figures).toHaveLength(2);
  expect(screen.getByText("Net after refund:")).toBeTruthy();
  // The accent follows the figure that carries the fact. With nothing kept, the
  // fact is the 500 that went back - an orange zero over a grey 500 made the
  // reader hunt upward for it.
  expect(String(figures[1].className).split(/\s+/)).toContain("text-orange-600");
  expect(String(figures[0].className).split(/\s+/)).toContain("text-gray-800");
  expect(String(screen.getByText("0.00 EGP").className).split(/\s+/)).toContain("text-gray-800");
});

it("shows a partial refund as three numbers that cannot be read as one", async () => {
  // The shape the row was filed on: 500 charged, 150 settled back, 350 kept.
  // `refundSettledMinor` is the marker that says the money moved, and the status
  // is left at Paid because there is no refunded status in the enum.
  await renderWith(order({ refundSettledMinor: 15000, refundedMinor: 15000 }));

  expect(screen.getByText("Paid, partly refunded")).toBeTruthy();
  expect(screen.getByText("Total Paid:")).toBeTruthy();
  expect(screen.getByText("500.00 EGP")).toBeTruthy();
  expect(screen.getByText("Refunded:")).toBeTruthy();
  expect(screen.getByText("150.00 EGP")).toBeTruthy();
  expect(screen.getByText("Net after refund:")).toBeTruthy();
  expect(screen.getByText("350.00 EGP")).toBeTruthy();
  // The non-disputed arm's gate, pinned on its own: 350 is money the order kept, so
  // there is no over-refund to describe. Drop `net < 0` from that arm and this card
  // prints "-150.00 EGP more has been refunded than this order was paid", a negative
  // amount of "more", which is why the gate needs a case that reds when it goes.
  expect(screen.queryByText(/more has been refunded than this order was paid/i)).toBeNull();
});

it("gives the three figures a hierarchy instead of one colour", async () => {
  await renderWith(order({ refundSettledMinor: 15000 }));

  // The net is what the seller keeps, so it carries the accent. The gross and the
  // amount that went back are context and stay neutral - three identical accents
  // means none of them is emphasised, which reads as three warnings.
  expect(String(screen.getByText("350.00 EGP").className).split(/\s+/)).toContain("text-orange-600");
  expect(String(screen.getByText("500.00 EGP").className).split(/\s+/)).toContain("text-gray-800");
  expect(screen.getByText("500.00 EGP").className).not.toContain("text-orange-600");
  expect(String(screen.getByText("150.00 EGP").className).split(/\s+/)).toContain("text-gray-800");
});

it("does not wear the paid colour on a partly refunded order", async () => {
  await renderWith(order({ refundSettledMinor: 15000 }));

  const label = screen.getByText("Paid, partly refunded");
  expect(label.className).not.toContain("text-green-600");
  expect(String(label.className).split(/\s+/)).toContain("text-gray-700");
});

it("says a requested refund has not been sent instead of printing it as returned", async () => {
  // A hand refund decision records the amount as a reservation. `netRevenueOf`
  // keeps the order at full value because the money has not gone back, and the
  // page has to say which of the two waits this is.
  await renderWith(order({ refundStatus: "manual", refundedMinor: 15000, refundOwedMinor: 15000 }));

  expect(screen.getByText("Paid, refund requested")).toBeTruthy();
  // The order card names the direction too: this is money the shop still has to send
  // back, on a card that also prints what the shop earned.
  expect(screen.getByText("Refunds still to send:")).toBeTruthy();
  expect(screen.getByText("150.00 EGP")).toBeTruthy();
  // The gross is context here too: the figure that wants the eye is the one still
  // to be sent, and it is the only one in the attention colour.
  expect(String(screen.getByText("500.00 EGP").className).split(/\s+/)).toContain("text-gray-800");
  expect(String(screen.getByText("150.00 EGP").className).split(/\s+/)).toContain("text-yellow-700");
  expect(screen.getByText(/has not been sent yet/)).toBeTruthy();
  // Nothing came back, so nothing claims it did.
  expect(screen.queryByText("Refunded:")).toBeNull();
  expect(screen.queryByText("Net after refund:")).toBeNull();
});

it("reports an open chargeback as money at risk, not as money returned", async () => {
  await renderWith(order({ refundStatus: "disputed" }));

  expect(screen.getByText("Paid, payment disputed")).toBeTruthy();
  expect(screen.getByText("At risk:")).toBeTruthy();
  // The order total and the amount at risk are the same figure here: the bank can
  // take the lot, and the page says so on both lines rather than hiding one.
  expect(screen.getAllByText("500.00 EGP")).toHaveLength(2);
  // Pinned in full, not by its opening clause: the second half is the part that
  // says what the figure beside it means, and "so the whole order can still be
  // taken back" contradicted the 350 printed above it with the suite green.
  expect(
    screen.getByText(
      /The buyer's bank is holding this payment, so what this order kept can still be taken back\./,
    ),
  ).toBeTruthy();
  expect(screen.queryByText("Refunded:")).toBeNull();
  expect(screen.queryByText("Net after refund:")).toBeNull();
});

it("refuses to price a refund the row recorded without an amount", async () => {
  await renderWith(
    order({ refundUnattributedAt: "2026-12-02T10:00:00Z", refundedMinor: null, refundStatus: null }),
  );

  expect(screen.getByText("Paid, refund recorded")).toBeTruthy();
  expect(screen.getByText(/without an amount/)).toBeTruthy();
  // No figure at all: any number here would be a guess about someone's money.
  expect(screen.queryByText("Refunded:")).toBeNull();
  expect(screen.queryByText("Net after refund:")).toBeNull();
  expect(screen.queryByText("At risk:")).toBeNull();
});

it("reads a provider-refunded order as refunded in full even with no amount on the row", async () => {
  // The provider's dashboard can move the money and only set the status. The
  // status rule says the whole order went back, so that figure is backed and the
  // page prices it rather than falling into the "no amount recorded" arm.
  await renderWith(
    order({ refundStatus: "refunded", refundedMinor: null, refundUnattributedAt: "2026-12-02T10:00:00Z" }),
  );

  expect(screen.getByText("Refunded in full")).toBeTruthy();
  expect(screen.getByText("Net after refund:")).toBeTruthy();
  expect(screen.getByText("0.00 EGP")).toBeTruthy();
});

it("does not call a part-refunded order finished when the rest is charged back", async () => {
  // Reachable, not theoretical: a settled partial moves the marker and leaves
  // refundStatus null (order-refund-record.ts:145-175), and the dispute writer
  // accepts a null refundStatus (orders.ts:1391-1405). The row then carries both
  // facts, and reporting only the refund made it a finished refund with the money
  // the bank may still take invisible.
  await renderWith(
    order({ refundStatus: "disputed", refundedMinor: 15000, refundSettledMinor: 15000 }),
  );

  const label = screen.getByText("Paid, partly refunded, payment disputed");
  expect(String(label.className).split(/\s+/)).toContain("text-yellow-600");
  expect(screen.getByText("Refunded:")).toBeTruthy();
  expect(screen.getByText("150.00 EGP")).toBeTruthy();
  // What the bank can still take is what the order kept, not the gross: 350, not
  // 500, which would count the refunded part a second time.
  expect(screen.getByText("At risk:")).toBeTruthy();
  expect(screen.getByText("350.00 EGP")).toBeTruthy();
  // Pinned in full, not by its opening clause: the second half is the part that
  // says what the figure beside it means, and "so the whole order can still be
  // taken back" contradicted the 350 printed above it with the suite green.
  expect(
    screen.getByText(
      /The buyer's bank is holding this payment, so what this order kept can still be taken back\./,
    ),
  ).toBeTruthy();
  // The at-risk figure is the net, so the net is not printed twice.
  expect(screen.queryByText("Net after refund:")).toBeNull();
});

it("says a cancelled order still has a refund it has not sent", async () => {
  // refund-obligations.ts:253 writes status Cancelled, refundStatus pending and no
  // refundOwedMinor, so the row has no amount to print and used to fall through to
  // a bare "Cancelled" with nothing said about the refund at all.
  await renderWith(order({ status: "Cancelled", refundStatus: "pending" }));

  const label = screen.getByText("Cancelled, refund pending");
  expect(String(label.className).split(/\s+/)).toContain("text-yellow-600");
  // No cap on the row, so nothing proves the queue still owns this refund - the release
  // matches `pending` too (`case-release.ts:74-79,102-107`) - and the card sends the seller
  // to the order instead of promising a send.
  expect(screen.getByText(/Check the order before sending anything/)).toBeTruthy();
  expect(screen.queryByText(/queued and has not been sent yet/)).toBeNull();
  expect(screen.queryByText("Refunded:")).toBeNull();
});

it("prints no at-risk figure when the bank has nothing left to take", async () => {
  // Fully refunded, then disputed. The figure would be zero, and a zero in the
  // attention colour on the one card that exists to show exposure reads as an
  // exposure of zero rather than an absence of one.
  await renderWith(
    order({ refundStatus: "disputed", refundedMinor: 50000, refundSettledMinor: 50000 }),
  );

  expect(screen.getByText("Paid, refunded in full, payment disputed")).toBeTruthy();
  expect(screen.getByText("Refunded:")).toBeTruthy();
  expect(screen.getAllByText("500.00 EGP")).toHaveLength(2);
  expect(screen.queryByText("At risk:")).toBeNull();
  expect(screen.getByText(/nothing left of this order for it to take back/)).toBeTruthy();
  // Nothing went back beyond the total, so the over-refund sentence stays out. Matched on the
  // clause that carries the fact rather than the old opening words: the sentence now leads with
  // the delta, so the old matcher would have passed on any card at all.
  expect(screen.queryByText(/more has been refunded than this order was paid/i)).toBeNull();
});

it("says the bank has taken the payment when the chargeback was lost", async () => {
  // Row 1272: a lost chargeback carries the loss record, and the close takes the refund status
  // off the row on the two paths that act on one (reconciliation.ts:845-854, :817-827). The
  // fixture here is the legacy row that kept "disputed" - closed before row 1102 added the
  // clear on 8 December - and the card must name the loss on it too. The status alone
  // therefore cannot tell an open dispute from a lost one, and the card told the seller the
  // payment could still be taken back after the bank had already taken it.
  await renderWith(order({ refundStatus: "disputed", chargebackLostAt: "2026-12-08T10:00:00Z" }));

  expect(screen.getByText("Paid, chargeback lost")).toBeTruthy();
  // The sentence that was false on this row, gone, and the true one in its place.
  expect(screen.queryByText(/can still be taken back/)).toBeNull();
  expect(
    screen.getByText(
      /The bank has taken this payment back: the chargeback was lost, so there is nothing left for it to take\./,
    ),
  ).toBeTruthy();
  // No exposure figure: there is nothing left for the bank to take, and a number in the
  // attention colour would read as an exposure rather than its absence.
  expect(screen.queryByText("At risk:")).toBeNull();
});

it("says the bank has taken the payment when the close left no refund status", async () => {
  // The lost-chargeback close records the loss and clears refundStatus to null in the same
  // transaction (reconciliation.ts:836-853), so this is the shape an ordinary loss leaves.
  // The card read the loss inside the "disputed" arm, so that row - the one that actually
  // lost the money - fell through to a plain "Paid" with no mention of the bank at all.
  await renderWith(order({ refundStatus: null, chargebackLostAt: "2026-12-08T10:00:00Z" }));

  expect(screen.getByText("Paid, chargeback lost")).toBeTruthy();
  expect(
    screen.getByText(
      /The bank has taken this payment back: the chargeback was lost, so there is nothing left for it to take\./,
    ),
  ).toBeTruthy();
  expect(screen.queryByText("At risk:")).toBeNull();
  expect(screen.queryByText(/can still be taken back/)).toBeNull();
});

it("stops saying the bank is holding the payment in the unattributed arm too", async () => {
  // Row 1272, second arm. This branch returns before the disputed one, so it carried
  // the same sentence: nothing clears `refundUnattributedAt` when a chargeback arrives,
  // and the lost close does not clear it either, so the row kept printing that the bank
  // was holding a payment it had already taken.
  await renderWith(
    order({
      refundStatus: "disputed",
      refundUnattributedAt: "2026-12-01T10:00:00Z",
      chargebackLostAt: "2026-12-08T10:00:00Z",
    }),
  );

  expect(screen.getByText("Paid, refund recorded, chargeback lost")).toBeTruthy();
  expect(screen.queryByText(/is holding the payment/)).toBeNull();
  expect(
    screen.getByText(
      /A refund was recorded on this order without an amount, so how much came back is not recorded here, and the bank has since taken this payment on a chargeback\./,
    ),
  ).toBeTruthy();
});

it("does not call a zero-total order refunded in full when it is disputed", async () => {
  // A fully discounted order took no money, so net is 0 with nothing refunded.
  // net <= 0 alone would read "refunded in full" about money nobody took.
  await renderWith(order({ total: 0, refundStatus: "disputed" }));

  expect(screen.getByText("Paid, payment disputed")).toBeTruthy();
  expect(screen.queryByText(/refunded in full/)).toBeNull();
  expect(screen.queryByText("Refunded:")).toBeNull();
  expect(screen.queryByText("At risk:")).toBeNull();
  // Same arm as the over-refund card, and it must not print that sentence.
  expect(screen.queryByText(/more has been refunded than this order was paid/i)).toBeNull();
});

it("says nothing is left to take when more went back than the order took", async () => {
  // A settled refund larger than the order: the anomaly is still visible, because
  // 550.00 prints above a total of 500.00, and the sentence stays true.
  await renderWith(
    order({ refundStatus: "disputed", refundedMinor: 55000, refundSettledMinor: 55000 }),
  );

  expect(screen.getByText("Paid, refunded in full, payment disputed")).toBeTruthy();
  expect(String(screen.getByText("550.00 EGP").className).split(/\s+/)).toContain("text-orange-600");
  expect(screen.queryByText("At risk:")).toBeNull();
  expect(screen.getByText(/nothing left of this order for it to take back/)).toBeTruthy();
  // Two numbers in two colours are only wrong if the seller does the subtraction, so the card
  // does it: 550 back against a 500 order is 50, printed. Pinned as the whole sentence, because
  // the part after the comma is what a seller acts on.
  expect(
    screen.getByText(/50\.00 EGP more has been refunded than this order was paid\./),
  ).toBeTruthy();
});

it("prints the over-refund delta and says nothing about its cause", async () => {
  // A one-piastre over-refund is the shape where the cause may well be rounding: both figures
  // are rounded to the piastre before the subtraction, and this function only ever knows the
  // difference between them. So the card prints the difference - 0.01 - and claims nothing
  // about why it is there. The old sentence ended "That is not a rounding difference", which
  // was a causal claim the code had no measurement behind, and it was false exactly here.
  await renderWith(order({ refundStatus: "refunded", refundedMinor: 50001 }));

  expect(
    screen.getByText("0.01 EGP more has been refunded than this order was paid."),
  ).toBeTruthy();
  expect(screen.queryAllByText(/rounding/i)).toHaveLength(0);

  cleanup();

  // The disputed arm says the same words for the same fact: one sentence, so a seller who sees
  // both cards is not left to work out whether they describe the same thing.
  await renderWith(
    order({ refundStatus: "disputed", refundedMinor: 50001, refundSettledMinor: 50001 }),
  );

  expect(
    screen.getByText(/0\.01 EGP more has been refunded than this order was paid\./),
  ).toBeTruthy();
  expect(screen.queryAllByText(/rounding/i)).toHaveLength(0);
});

it("names a dispute on a row whose refund amount was never attributed", async () => {
  // The unattributed arm has to stay first, because it refuses to price a row
  // netRevenueOf answers 0 for. A dispute can sit on top of it - the stamp is not
  // cleared when a chargeback arrives - so the words carry both facts.
  await renderWith(
    order({
      refundStatus: "disputed",
      refundedMinor: null,
      refundUnattributedAt: "2026-12-02T10:00:00Z",
    }),
  );

  expect(screen.getByText("Paid, refund recorded, payment disputed")).toBeTruthy();
  expect(screen.getByText(/without an amount/)).toBeTruthy();
  expect(screen.getByText(/buyer's bank is holding the payment as well/)).toBeTruthy();
  expect(screen.queryByText("Refunded:")).toBeNull();
  expect(screen.queryByText("At risk:")).toBeNull();
});

// `manual` and `manual_pending` record no amount and prove no obligation: the released-
// reservation writer leaves exactly this status behind after clearing the cap
// (`case-decision.ts:705-714`), so the card sends the seller to the order to check rather
// than promising a payment someone is waiting to send.
it("sends the seller to the order on a manual refund instead of promising a payment", async () => {
  await renderWith(order({ refundStatus: "manual" }));

  expect(screen.getByText("Paid, refund needs a person")).toBeTruthy();
  expect(screen.getByText(/Check the order before sending anything/)).toBeTruthy();
  expect(screen.queryByText(/waiting for someone to send it/)).toBeNull();
});

it("says the same on a manual_pending refund, one status over", async () => {
  await renderWith(order({ status: "Cancelled", refundStatus: "manual_pending" }));

  expect(screen.getByText("Cancelled, refund needs a person")).toBeTruthy();
  expect(screen.getByText(/Check the order before sending anything/)).toBeTruthy();
  expect(screen.queryByText(/waiting for someone to send it/)).toBeNull();
});

it("leaves a paid order with no refund alone", async () => {  await renderWith(order());

  const label = screen.getByText("Paid");
  expect(String(label.className).split(/\s+/)).toContain("text-green-600");
  expect(screen.getByText("Total Paid:")).toBeTruthy();
  // A paid order's card is exactly what it was: the gross keeps the accent.
  expect(String(screen.getByText("500.00 EGP").className).split(/\s+/)).toContain("text-orange-600");
  expect(screen.queryByText("Refunded:")).toBeNull();
  expect(screen.queryByText("Net after refund:")).toBeNull();
  expect(screen.queryByText(/refund/)).toBeNull();
});

// The state these cases hand the page is folded from a real log, not written as a literal.
//
// A hand-built moneyState proves the page reads a field; a folded one proves it reads what
// the writer would have produced, which is the thing that has to agree with the buyer's
// page. The fold is the same function the order service runs (packages/utils/order-state.ts)
// and the same one that writes the snapshot on the row, so an arm that changes moves these
// cases with it rather than leaving them asserting a shape nothing produces any more.
const log = (kinds: string[]) =>
  kinds.map((kind, index) => ({
    seq: index + 1,
    kind,
    actorType: "provider",
    at: "2026-12-01T10:00:00Z",
    data: {},
  })) as StoredOrderEvent[];

// Placed and paid, not yet moved: the state a lost chargeback lands on.
const PAID_AND_UNMOVED = ["order_placed", "payment_settled"];

it("answers the state from the fold, not from the column, when the row carries one", async () => {
  // A lost chargeback: the close clears the refund status and leaves the status Paid, so the
  // column predicate said the order was paid over money the bank had taken. The fold says
  // the money is disputed, and that is what the seller is told.
  await renderWith(
    order({
      status: "Paid",
      refundStatus: null,
      chargebackLostAt: "2026-12-05T10:00:00Z",
      stateKnown: true,
      state: deriveOrderState(log([...PAID_AND_UNMOVED, "chargeback_opened", "chargeback_lost"])),
    }),
  );

  expect(screen.getByText("Order placed, chargeback lost")).toBeTruthy();
  expect(screen.queryByText("Paid, chargeback lost")).toBeNull();
});

it("keeps the column answer for a row with no log at all", async () => {
  // Nothing to fold, so the column is the only thing that can answer - the same rule the
  // order's own state read applies.
  await renderWith(
    order({
      status: "Paid",
      refundStatus: null,
      chargebackLostAt: "2026-12-05T10:00:00Z",
      stateKnown: false,
      state: null,
    }),
  );

  expect(screen.getByText("Paid, chargeback lost")).toBeTruthy();
});

it("does not call an order paid when the fold says the money never arrived", async () => {
  // The column says Paid; the log says the payment never settled. `paid` is the fold's
  // answer, so the total line does not claim the seller was paid it.
  await renderWith(
    order({ status: "Paid", stateKnown: true, state: deriveOrderState(log(["order_placed"])) }),
  );

  // The state, not the column: the seller is told the order is waiting for its payment.
  expect(screen.getByText(/Waiting for payment/)).toBeTruthy();
  // And the total is not labelled as money the seller was paid. This is the assertion that
  // pins the boolean: the label reads `paid` now, so a predicate that goes back to the
  // column's "Paid" reddens here even though the status text above still comes from the fold.
  expect(screen.getByText("Order total:")).toBeTruthy();
  expect(screen.queryByText("Total Paid:")).toBeNull();
});
