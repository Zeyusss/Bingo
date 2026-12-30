/**
 * @jest-environment jsdom
 */
// Row 2101: the buyer's card offered Cancel Order on rows the route always refuses.
//
// The card decided from its own list of money-outcome kinds and the route refused from
// `order.refundStatus != null`, so the two drifted the moment a state was added to either.
// The shape of the drift is a button that always comes back 409, and two were live: a fully
// refunded order (driven at 1045c80b, order 5d5b91: Paid, refundStatus "refunded", 3000 of
// 3000 back - the card showed the button, the route answered "already being refunded or is
// under a payment dispute") and every refund_pending, manual, unverified and failed row.
//
// The card asks the route's own predicate now, so the tests here are written against the
// declared sets rather than against today's list: every refund state in REFUND_STATES must
// hide the button, and every money-outcome kind must be accounted for as one the route allows
// or one the card must not offer. A state or a kind added later fails these on its own
// instead of waiting for a buyer to press a button and get a 409.
import { render, screen, cleanup, waitFor } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const mockOrderId = "64b7f0f0f0f0f0f0f0f0f0f0";
jest.mock("next/navigation", () => ({
  useParams: () => ({ orderId: mockOrderId }),
}));
jest.mock("next/link", () => ({
  __esModule: true,
  default: ({ href, children, ...rest }: any) => (
    <a href="#" {...rest}>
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
  toMinorUnits: (value: number) => Math.round(Number(value) * 100),
  formatEgp: (value: number) => `${value} EGP`,
}));

const getMock = jest.fn();
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...args: any[]) => getMock(...args), post: jest.fn(), put: jest.fn() },
}));

import OrderPage from "../../apps/user-ui/src/app/(routes)/order/[orderId]/page";
import { REFUND_STATES } from "../../packages/utils/refund-copy";
import { MONEY_OUTCOME_KINDS, type MoneyOutcome } from "../../packages/utils/money-outcome";
import {
  cancelledInLogRefusesCancel,
  refundOnRecordRefusesCancel,
  refundSettledRefusesCancel,
  refundStateRefusesCancel,
} from "../../packages/utils/cancel-refusal";

const state = (over: Record<string, any> = {}) => ({
  status: "Paid",
  deliveryStatus: "Processing",
  moneyState: "paid",
  headline: "placed",
  problemOpen: false,
  problemResolved: false,
  caseOpen: false,
  refundedMinor: 0,
  unknownKinds: [],
  ...over,
});

// A paid, unpacked order: exactly the row the button is for when nothing has gone back.
const row = (over: Record<string, any> = {}) => ({
  id: mockOrderId,
  status: "Paid",
  paymentMethod: "Credit Card",
  total: 500,
  refundStatus: null,
  refundSweepStopped: null,
  items: [],
  createdAt: new Date("2026-12-01T10:00:00Z").toISOString(),
  state: state(),
  ...over,
});

const route = (order: any) =>
  getMock.mockImplementation(async (url: string) => {
    if (String(url).includes("/cases/")) {
      throw Object.assign(new Error("no case"), { response: { status: 404 } });
    }
    if (String(url).includes("/help-request/")) {
      return { data: { helpRequest: null, openCase: null, canOpenCase: false } };
    }
    return { data: { order } };
  });

const button = () => screen.queryByText(/Cancel Order/);

afterEach(() => {
  cleanup();
  getMock.mockReset();
});

it("offers the cancel on a pending cash order stored as the channel the writers write", async () => {
  // The page tested the raw column with /cash on delivery/i in two places. The writers store `cod`
  // now, so that test answered false on every cash order placed after the change: the buyer lost
  // the cancel button, and the dispute POST threw before the order was held from auto-receive. It
  // stayed green here because every fixture in this file said "Credit Card" or "Cash on Delivery".
  route(row({ status: "Pending", paymentMethod: "cod" }));
  render(<OrderPage />);
  await waitFor(() => expect(button()).toBeTruthy());
});

it("reads the payment method through the shared test, not a regex over the stored value", () => {
  // The dispute site is behind a form this harness does not open, so it is pinned at the source:
  // a regex over the column here would answer false for every row the writers now write. The
  // dispute stamp asks the shared `canReportDeliveryProblem(order)` now, so the cancel button is
  // the one place left that reads the column, and it reads it through the shared test.
  const source = readFileSync(
    join(__dirname, "../../apps/user-ui/src/app/(routes)/order/[orderId]/page.tsx"),
    "utf8",
  );
  expect(source).not.toMatch(/\/cash on delivery\/i/);
  expect(source.match(/isCashOnDelivery\(order\?\.paymentMethod\)/g) ?? []).toHaveLength(1);
  expect(source.match(/canReportDeliveryProblem\(order\)/g) ?? []).toHaveLength(1);
});

it("offers the button on a paid order with no refund state", async () => {
  route(row());
  render(<OrderPage />);
  await waitFor(() => expect(screen.getByText(/Total Paid/)).toBeTruthy());
  expect(button()).toBeTruthy();
});

// The trap this cut had to clear: a predicate that fails closed on a row it cannot price will
// hide the button on EVERY order if it is hoisted into the card without its inputs. The ordinary
// buyer is the case that reds when that happens - Paid, nothing settled, no money state, nothing
// on the log - and it is asserted through the predicate and through the page, because a page-level
// assertion alone would pass on a card that hides the button for another reason.
it("offers the cancel on an order with nothing back, the row a hoisted predicate would take out", async () => {
  expect(refundSettledRefusesCancel({ refundSettledMinor: 0, moneyState: "paid" })).toBe(false);
  expect(refundSettledRefusesCancel({ refundSettledMinor: null, moneyState: null })).toBe(false);
  expect(refundSettledRefusesCancel({})).toBe(false);
  // The route's own question on the same row: it allows it, so the two agree here.
  expect(
    refundOnRecordRefusesCancel({
      refundSettledMinor: 0,
      moneyState: "paid",
      totalMinor: 50000,
      refundedMinor: 0,
    }),
  ).toBe(false);

  route(row({ refundSettledMinor: 0, state: state({ moneyState: "paid" }) }));
  render(<OrderPage />);
  await waitFor(() => expect(screen.getByText(/Total Paid/)).toBeTruthy());
  expect(button()).toBeTruthy();
});

// The other column the button used to decide from. `orders.status` is a projection and the log
// is the record: ORD-1089's row reads Paid while its own log has already ended it, so the card
// offered Cancel Order on an order the log says is cancelled - and the route accepted it, landing
// a second cancellation, restocking units that were already back, and on a cash row recording a
// refund of cash nobody collected. Both readers ask the fold's `wasCancelled` now.
it("hides the button on a row whose log has ended it, while the column still says Paid", async () => {
  // The predicate itself, both ways: true only for the fold's answer, and never for a row the
  // fold has not ended (or one whose state has not loaded).
  expect(cancelledInLogRefusesCancel({ wasCancelled: true })).toBe(true);
  expect(cancelledInLogRefusesCancel({ wasCancelled: false })).toBe(false);
  expect(cancelledInLogRefusesCancel(null)).toBe(false);
  expect(cancelledInLogRefusesCancel(undefined)).toBe(false);

  route(row({ status: "Paid", state: state({ status: "Cancelled", wasCancelled: true }) }));
  render(<OrderPage />);
  await waitFor(() => expect(screen.getByText(/Order #/)).toBeTruthy());
  expect(button()).toBeNull();
});

// The control for the case above: the same paid row, the same card, a log that has not ended.
// Without it the case would pass on a page that hides the button from everyone.
it("offers the button on the same paid row when the log has not ended", async () => {
  route(row({ status: "Paid", state: state({ wasCancelled: false }) }));
  render(<OrderPage />);
  await waitFor(() => expect(screen.getByText(/Total Paid/)).toBeTruthy());
  expect(button()).toBeTruthy();
});

// Every state the refund vocabulary can put on a row, except the one that produced no money.
// Each one here is a status the route refuses on, so each one is a button that would come back
// 409. `failed` is the exception and has its own case below (row 1462): the provider answered no,
// or nothing was ever sent, so nothing moved and the cancel is the route that sends what is owed.
it.each(REFUND_STATES.filter((status) => status !== "failed"))("hides the button on a row whose refund status is %s", async (status) => {
  // The predicate the route uses, asserted here so this case is about the shared rule rather
  // than about one screen's opinion of it.
  expect(refundStateRefusesCancel(status)).toBe(true);

  route(row({ refundStatus: status }));
  render(<OrderPage />);
  // The page has to have rendered before "no button" means anything, and this used to wait on
  // "Total Paid" - the sentence a refunded row no longer carries. A locator that names the text a
  // change exists to correct is a hidden coupling: these two cases were green while the page told
  // a buyer they had paid money that had come back. The heading is structural, so it survives any
  // rewording of the block. The subject of the case, the hidden button, is unchanged.
  await waitFor(() => expect(screen.getByText(/Order #/)).toBeTruthy());
  expect(button()).toBeNull();
});

it("offers the button on a row whose last refund attempt failed", async () => {
  // Row 1462. `failed` is the record of an attempt that produced no money - the provider said no,
  // or nothing was ever sent - and the cancellation's own write replaces the state with "pending"
  // and queues the refund that attempt left owing. Refusing it left a paid order the operator could
  // not close while the buyer waited, so the button is offered and the route accepts it.
  expect(refundStateRefusesCancel("failed")).toBe(false);

  route(row({ refundStatus: "failed" }));
  render(<OrderPage />);
  await waitFor(() => expect(screen.getByText(/Order #/)).toBeTruthy());
  expect(button()).toBeTruthy();
});

// The two shapes where money has already gone back and no status records it. Both are live:
// ORD-1205's row (150.00 of 500.00 settled, no status) and ORD-9301981 (the refund only in the
// log, columns empty). The route refuses both with the same predicate, so the button and the
// door agree - and this is the pair that used to be backwards, with the button offered on the
// settled partial and hidden on a pending one.
it("hides the button on a row whose partial refund has settled", async () => {
  expect(refundSettledRefusesCancel({ refundSettledMinor: 15000, moneyState: "partly_refunded" })).toBe(true);

  route(row({ refundSettledMinor: 15000, state: state({ moneyState: "partly_refunded" }) }));
  render(<OrderPage />);
  await waitFor(() => expect(screen.getByText(/Order #/)).toBeTruthy());
  expect(button()).toBeNull();
});

it("hides the button on a row the route would now allow, because the page cannot price it", async () => {
  // The second screen-only exception, and the only one this cut adds. hand-settle-double-pay's
  // row - 300.00 paid, the whole order committed to a refund, 200.00 settled - is allowed by the
  // route, because the claim's remainder is 0 and there is nothing left to misprice. The card
  // cannot ask that question: the buyer's payload carries the settled figure and deliberately not
  // the committed one, since a reservation would read on this page as money already returned
  // (order-detail-buyer-refund-view.spec.ts pins that). So the card answers "cannot say", and
  // cannot say refuses. Hiding a cancel the door would allow is the direction this rule tolerates;
  // offering one that comes back 409 is the direction row 2101 was.
  expect(
    refundOnRecordRefusesCancel({
      refundSettledMinor: 20000,
      moneyState: "partly_refunded",
      totalMinor: 30000,
      refundedMinor: 30000,
    }),
  ).toBe(false);
  expect(refundSettledRefusesCancel({ refundSettledMinor: 20000, moneyState: "partly_refunded" })).toBe(true);

  route(
    row({
      total: 300,
      refundSettledMinor: 20000,
      state: state({ moneyState: "partly_refunded" }),
    }),
  );
  render(<OrderPage />);
  await waitFor(() => expect(screen.getByText(/Order #/)).toBeTruthy());
  expect(button()).toBeNull();
});

it("says nothing when every penny of the committed refund has settled", async () => {
  // Absent because nothing is unpaid - the first of the two reasons this file pins, and the one
  // about the figure rather than the gate. The row is built so the figure is the only thing that
  // can suppress the sentence: `manual_pending` is a state the ledger reserves money against, so
  // the gate passes, and 150.00 committed with 150.00 settled leaves 0 in flight.
  //
  // This case used to assert the opposite on the same fixture - "350 EGP", the order total less
  // what had settled. That is the false promise the cut removes: the row's own committed figure
  // leaves nothing to pay, so 350.00 was money nobody had agreed to send. Keeping the old name
  // with the assertion inverted would have left the name claiming the remainder, so it is renamed
  // for the fact it pins.
  route(
    row({
      total: 500,
      refundStatus: "manual_pending",
      refundedMinor: 15000,
      refundSettledMinor: 15000,
      state: state({ moneyState: "partly_refunded", refundedMinor: 15000 }),
    }),
  );
  render(<OrderPage />);
  await waitFor(() => expect(screen.getByText(/Order #/)).toBeTruthy());

  expect(screen.queryByTestId("refund-finishing")).toBeNull();
  // The button is gone as well: the refund on record closes the cancel door, so the page has to be
  // silent rather than offering a cancel the route refuses.
  expect(button()).toBeNull();
});

it("says nothing when an amount is recorded and no state says a payment is under way", async () => {
  // Absent because nothing says a payment is under way - the second reason, and the one that has to
  // be separated from the first. 150.00 is committed and nothing is recorded as settled, so the
  // arithmetic says 150.00 is unpaid; the row still carries no refund state and no case carries one
  // either. The column records an amount, and a state is what says someone is paying it. A page
  // that printed "150.00 EGP is still to be paid to you" here would promise a refund the platform
  // has never said it is making, which is worse than the remainder sentence this cut removes.
  //
  // The gate is what suppresses it, not the figure arm: that is why the fixture keeps its empty
  // settlement marker and its empty state, and why the case above it builds a row the gate passes.
  route(
    row({
      total: 500,
      refundedMinor: 15000,
      refundSettledMinor: null,
      state: state({ moneyState: "partly_refunded", refundedMinor: 15000 }),
    }),
  );
  render(<OrderPage />);
  await waitFor(() => expect(screen.getByText(/Order #/)).toBeTruthy());

  expect(screen.queryByTestId("refund-finishing")).toBeNull();
  expect(screen.queryByText(/still to be paid to you/)).toBeNull();
});

it("says nothing when neither figure records what came back", async () => {
  // Both empty and the state still says partly refunded: there is no figure the record holds, so
  // there is no sentence. Suppressed rather than printed against the total.
  route(
    row({
      total: 500,
      refundedMinor: null,
      refundSettledMinor: null,
      state: state({ moneyState: "partly_refunded", refundedMinor: 0 }),
    }),
  );
  render(<OrderPage />);
  await waitFor(() => expect(screen.getByText(/Order #/)).toBeTruthy());

  expect(screen.queryByTestId("refund-finishing")).toBeNull();
});

it("says nothing about finishing a refund on an order with no refund on it", async () => {
  // The other half of the predicate: nothing has come back, so nothing is being finished - the
  // buyer's own cancel is the route and it is still there. This is the case that pins the predicate
  // rather than the remainder: the remainder on this row is the whole order, and a line that only
  // asked "is anything outstanding" would print here.
  route(row({ total: 500, state: state({ moneyState: "paid" }) }));
  render(<OrderPage />);
  await waitFor(() => expect(screen.getByText(/Order #/)).toBeTruthy());

  expect(screen.queryByTestId("refund-finishing")).toBeNull();
  expect(button()).toBeTruthy();
});

it("says nothing about finishing a refund on a fully refunded order", async () => {
  // The failure this direction usually breaks: a sentence promising a finish to something already
  // finished. Nothing is outstanding, so nothing is owed and the line is absent everywhere.
  route(
    row({
      total: 500,
      refundedMinor: 50000,
      refundSettledMinor: 50000,
      state: state({ moneyState: "refunded", refundedMinor: 50000 }),
    }),
  );
  render(<OrderPage />);
  await waitFor(() => expect(screen.getByText(/Order #/)).toBeTruthy());

  // One assertion, not two: the phrase this case used to also search for ("finishing the rest of
  // the refund") exists only in comments - refund-in-flight.ts:4 and refund-in-flight.spec.ts:2 -
  // and the page prints the state through the `refund-finishing` test id above. A query for words
  // the page cannot print is a line that cannot fail, so it was deleted rather than left as
  // coverage. The absence assertion above is the one that would catch a refund line on this row.
  expect(screen.queryByTestId("refund-finishing")).toBeNull();
});

it("hides the button when the row cannot price the remainder at all", async () => {
  // The fail-closed arm: money came back and the page has no total to measure a remainder
  // against, so it cannot show that nothing is left. It refuses, which is the side that cannot
  // be wrong in the buyer's direction.
  expect(refundSettledRefusesCancel({ refundSettledMinor: 20000, moneyState: "partly_refunded" })).toBe(true);

  route(row({ total: null, refundSettledMinor: 20000, state: state({ moneyState: "partly_refunded" }) }));
  render(<OrderPage />);
  await waitFor(() => expect(screen.getByText(/Order #/)).toBeTruthy());
  expect(button()).toBeNull();
});

it("hides the button on a row whose refund is recorded only in its log", async () => {
  // The amount is not on the row at all: the fold is the only thing that says money came back.
  expect(refundSettledRefusesCancel({ refundSettledMinor: null, moneyState: "partly_refunded" })).toBe(true);
  expect(refundSettledRefusesCancel({ refundSettledMinor: null, moneyState: "refunded" })).toBe(true);
  // Not a guard against every row: the paid order with nothing back keeps its button, which is
  // the case at the top of this file.
  expect(refundSettledRefusesCancel({ refundSettledMinor: 0, moneyState: "paid" })).toBe(false);
  expect(refundSettledRefusesCancel({ refundSettledMinor: null, moneyState: null })).toBe(false);

  route(row({ state: state({ moneyState: "partly_refunded" }) }));
  render(<OrderPage />);
  await waitFor(() => expect(screen.getByText(/Order #/)).toBeTruthy());
  expect(button()).toBeNull();
});

it("refuses a stored empty-string status, which a truthiness test would let through", async () => {
  // The one case that pins the predicate itself rather than a caller, and the only reason it is
  // written as a literal: an empty string is not in the refund vocabulary, so the walk above
  // cannot reach it, and a "simplification" to `Boolean(refundStatus)` would answer false where
  // the route answers true. The route would then cancel an order that carries a stored status
  // and refund over it - the double pay the null test exists to prevent.
  expect(refundStateRefusesCancel("")).toBe(true);
  expect(refundStateRefusesCancel(null)).toBe(false);
  expect(refundStateRefusesCancel(undefined)).toBe(false);

  route(row({ refundStatus: "" }));
  render(<OrderPage />);
  await waitFor(() => expect(screen.getByText(/Total Paid/)).toBeTruthy());
  expect(button()).toBeNull();
});

it("accounts for every money-outcome kind, so a kind added later fails here", () => {
  // The route allows a cancel exactly when it refuses on no refund state. Each kind therefore
  // lands in one of three places, and a kind in none of them is a kind nobody decided about:
  const allowedByRoute: MoneyOutcome["kind"][] = ["not_charged", "with_the_shop"];
  const refusedByRoute: MoneyOutcome["kind"][] = ["owed", "given_back", "disputed_open"];
  // Hidden on the card even though the route would allow it: a lost chargeback keeps no
  // refund status, so the route would cancel it and refund nothing. There is nothing left to
  // cancel, and the screen does not offer a control whose only effect is to close an order.
  const hiddenOnTheCardOnly: MoneyOutcome["kind"][] = ["taken_back_by_bank"];

  for (const kind of MONEY_OUTCOME_KINDS) {
    const accounted =
      allowedByRoute.includes(kind) || refusedByRoute.includes(kind) || hiddenOnTheCardOnly.includes(kind);
    expect({ kind, accounted }).toEqual({ kind, accounted: true });
  }
});

// The delivery step is the third column the button decided from, and until now it decided with
// its own literal: `!deliveryStatus || deliveryStatus === "Ordered"`. The route asks
// `isCancellableDeliveryStatus`, which refuses Packed and every step past it and accepts
// everything else, so the two disagreed on every value outside that pair - a legacy string no
// order should hold, and `Cancelled`, where the route would still take the cancel and the page
// offered nothing. This case is written against the declared set rather than against today's
// list, so a step added later fails here instead of becoming a button that never appears or a
// button that always comes back 400.
import { DELIVERY_STATUSES, isCancellableDeliveryStatus } from "../../packages/utils/delivery-status";

it.each([...DELIVERY_STATUSES, "Processing", "Order Confirmed"])(
  "asks the route's delivery rule on a row whose delivery status is %s",
  async (deliveryStatus) => {
    // The shared rule first, so this case is about one predicate rather than one screen's
    // opinion of it: packed and past it is refused, everything else is not.
    const routeWouldTakeIt = isCancellableDeliveryStatus(deliveryStatus);
    expect(routeWouldTakeIt).toBe(!["Packed", "Shipped", "Out for Delivery", "Delivered"].includes(deliveryStatus));

    route(row({ deliveryStatus, state: state({ deliveryStatus }) }));
    render(<OrderPage />);
    await waitFor(() => expect(screen.getByText(/Order #/)).toBeTruthy());
    expect(!!button()).toBe(routeWouldTakeIt);
  }
);
