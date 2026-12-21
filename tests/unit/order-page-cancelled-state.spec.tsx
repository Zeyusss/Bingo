/**
 * @jest-environment jsdom
 */
// The buyer's order page for an order whose history says it was cancelled.
//
// The page used to draw five step names and pick one from `deliveryStatus`, with a
// stand-in word for anything it did not recognise. A cancelled order carries
// "Cancelled", which is not one of the five, so the buyer got five grey dots and a
// "Payment Status" line. The status now comes from the state the server derives
// from the order's own events, and the step bar is gone.
//
// These cases pin the cancelled shape, the two voices it has (the buyer's own
// cancellation and anyone else's), the refund line under it, and the one case that
// is not a state at all: an order with no history, which must not borrow the words
// of a state it does not have.
import { render, screen, cleanup, fireEvent, waitFor } from "@testing-library/react";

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
const putMock = jest.fn();
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: {
    get: (...args: any[]) => getMock(...args),
    post: jest.fn(),
    put: (...args: any[]) => putMock(...args),
  },
}));

import OrderPage from "../../apps/user-ui/src/app/(routes)/order/[orderId]/page";
import { deriveOrderState } from "@packages/utils/order-state";
import { refundLineFor } from "@packages/utils/refund-copy";

const state = (over: Record<string, any> = {}) => ({
  status: "Cancelled",
  deliveryStatus: "Cancelled",
  moneyState: "unpaid",
  headline: "cancelled",
  problemOpen: false,
  problemResolved: false,
  caseOpen: false,
  refundedMinor: 0,
  unknownKinds: [],
  ...over,
});

const order = (over: Record<string, any> = {}) => ({
  id: "64b7f0f0f0f0f0f0f0f0f0f0",
  status: "Cancelled",
  deliveryStatus: "Cancelled",
  paymentMethod: "card",
  total: 500000,
  items: [],
  createdAt: new Date("2026-12-01T10:00:00Z").toISOString(),
  // A promise left behind by the ship step: the cancel paths do not clear it, so
  // a cancelled order can still carry one and must not print it.
  estimatedDeliveryAt: new Date("2026-12-05T00:00:00Z").toISOString(),
  ...over,
});

const route = (payload: any) =>
  getMock.mockImplementation(async (url: string) => {
    if (String(url).includes("/cases/")) {
      throw Object.assign(new Error("no case"), { response: { status: 404 } });
    }
    if (String(url).includes("/help-request/")) {
      return { data: { helpRequest: null, openCase: null, canOpenCase: false } };
    }
    return { data: payload };
  });

const renderPage = async (payload: any) => {
  route(payload);
  render(<OrderPage />);
  await waitFor(() => expect(screen.getByText(/Order #/)).toBeTruthy());
};

afterEach(cleanup);

describe("a cancelled order on the buyer's page", () => {
  it("reads Cancelled, says the buyer did it, and draws no step bar", async () => {
    await renderPage({
      order: order({ state: state(), stateKnown: true, cancelledBy: "buyer" }),
    });

    // The status line carries the word; the payment block below it says nothing for
    // a cancelled state, because the status and the refund line have already said it.
    expect(screen.getAllByText("Cancelled").length).toBeGreaterThan(0);
    expect(screen.getByText("You cancelled this order.")).toBeTruthy();

    // The step names are gone from the page, so none of them can be found.
    for (const step of ["Out for Delivery", "Packed", "Shipped"]) {
      expect(screen.queryByText(step)).toBeNull();
    }
    expect(screen.queryByText(/processing/i)).toBeNull();
    // And the delivery promise the cancel left behind is not printed.
    expect(screen.queryByText(/Estimated delivery/)).toBeNull();
  });

  it("a cancelled order whose parcel arrived says so beside the cancellation", async () => {
    // A platform closer leaves deliveryStatus where it was, so a delivered order can end as
    // Cancelled. The buyer is owed both facts: the order ended, and the parcel came.
    await renderPage({
      order: order({
        deliveryStatus: "Delivered",
        state: state({ deliveryStatus: "Delivered", wasDelivered: true }),
        stateKnown: true,
        cancelledBy: null,
      }),
    });

    expect(screen.getByText("This order was cancelled.")).toBeTruthy();
    expect(screen.getByText("Your parcel arrived.")).toBeTruthy();
  });

  it("says the parcel arrived on a cancelled order whose step the cancellation replaced", async () => {
    // The shape the shared cancel helper produces: it writes deliveryStatus "Cancelled"
    // in the same update as the status, so the column no longer holds the arrival. The
    // fold keeps it as its own fact and the service sends it; the page renders it.
    await renderPage({
      order: order({
        deliveryStatus: "Cancelled",
        state: state({ deliveryStatus: "Cancelled", wasDelivered: true }),
        stateKnown: true,
        cancelledBy: null,
      }),
    });

    expect(screen.getByText("This order was cancelled.")).toBeTruthy();
    expect(screen.getByText("Your parcel arrived.")).toBeTruthy();
  });

  it("says nothing about a parcel on a cancelled order that never had one", async () => {
    // The falsifiable half: with the arrival unset the page must stay silent, or the
    // condition could be `true` and every cancelled order would claim a delivery.
    await renderPage({
      order: order({
        deliveryStatus: "Cancelled",
        state: state({ deliveryStatus: "Cancelled", wasDelivered: false }),
        stateKnown: true,
        cancelledBy: null,
      }),
    });

    expect(screen.getByText("This order was cancelled.")).toBeTruthy();
    expect(screen.queryByText("Your parcel arrived.")).toBeNull();
  });

  it("reads a partial refund in the order's own units, not as a full refund", async () => {
    // The state here is HAND-BUILT: no writer records a refund order event yet, so
    // `partly_refunded` cannot be reached from a real payload. What this case pins is
    // the renderer's boundary - that a settled figure is compared to the total in the
    // same unit - not that production can produce the state.
    // The page hands the view `order.total`, which orders.ts:276 writes in major
    // units, while `refund_settled` records `amountMinor` in piastres. Comparing the
    // two directly made a 1,500.00 EGP refund of a 5,000.00 EGP order satisfy the
    // full-refund guard, and the buyer was told the whole refund had been issued.
    await renderPage({
      order: order({
        total: 5000,
        refundStatus: "refunded",
        state: state({
          status: "Paid",
          deliveryStatus: "Delivered",
          moneyState: "partly_refunded",
          headline: "delivered",
          refundedMinor: 150000,
        }),
        stateKnown: true,
      }),
    });

    // #1328's pair, not a second sentence: the refunded figure against the total, then
    // the line under it that says when the money shows up.
    expect(screen.getByText("1,500.00 EGP of 5,000.00 EGP has been refunded.")).toBeTruthy();
    expect(
      screen.getByText(
        "It can take 5 to 10 business days to appear in your bank or wallet, depending on your provider."
      )
    ).toBeTruthy();
    // The builder's sentence must not appear in this state. Asserted against the
    // builder rather than a literal: a negative assertion on a string that no longer
    // exists can never fail, whatever the page prints.
    expect(screen.queryByText(refundLineFor("refunded"))).toBeNull();
  });

  it("renders the refund sentence for an unverified refund, from the events the writers record", async () => {
    // The fold of the four events this path actually records: placed, paid, cancelled,
    // and the unverified transition. `refund_unverified` carries a money fact, so the
    // page suppresses the column line - and until the view had an arm for it, it pushed
    // nothing either, so the buyer read a cancelled order with no refund line at all.
    const folded = deriveOrderState([
      { seq: 1, kind: "order_placed", actorType: "buyer", data: {} },
      { seq: 2, kind: "payment_settled", actorType: "provider", data: {} },
      { seq: 3, kind: "cancelled", actorType: "buyer", data: {} },
      { seq: 4, kind: "refund_unverified", actorType: "system", data: {} },
    ]);

    await renderPage({
      order: order({
        refundStatus: "unverified",
        state: folded,
        stateKnown: true,
        cancelledBy: "buyer",
      }),
    });

    expect(
      screen.getByText(
        "We could not reach your payment provider to check this refund. We will try again, and this page will show the answer once we have it."
      )
    ).toBeTruthy();
  });

  it("stays impersonal when someone else cancelled", async () => {
    await renderPage({
      order: order({ state: state(), stateKnown: true, cancelledBy: "admin" }),
    });

    // The status line carries the word; the payment block below it says nothing for
    // a cancelled state.
    expect(screen.getAllByText("Cancelled").length).toBeGreaterThan(0);
    expect(screen.getByText("This order was cancelled.")).toBeTruthy();
    expect(screen.queryByText("You cancelled this order.")).toBeNull();
  });

  it("puts the refund in flight under the status, not in place of it", async () => {
    // The payload the writers actually record, folded: order_placed, payment_settled,
    // then cancelled. No refund ORDER event exists - the refund_settled strings in
    // case-decision.ts are case_events - so the fold's moneyState stays "paid" and the
    // state cannot speak about money at all. The page's own refund line is the only
    // thing that can, which is why gating it on `order.state` existing rendered this
    // order with no refund sentence while a refund was genuinely owed.
    const folded = deriveOrderState([
      { seq: 1, kind: "order_placed", actorType: "buyer", at: "2026-12-01T10:00:00Z" },
      { seq: 2, kind: "payment_settled", actorType: "system", at: "2026-12-01T10:01:00Z" },
      { seq: 3, kind: "cancelled", actorType: "buyer", at: "2026-12-02T10:00:00Z" },
    ]);
    // The case is only about the gate if the fold really cannot speak money.
    expect(folded?.moneyState).toBe("paid");
    expect(folded?.headline).toBe("cancelled");
    await renderPage({
      order: order({
        refundStatus: "pending",
        state: folded,
        stateKnown: true,
        cancelledBy: "buyer",
      }),
    });

    // The word appears twice on purpose: the status line, and the payment block
    // below it, which still reads the order's own status column.
    expect(screen.getAllByText("Cancelled").length).toBeGreaterThan(0);
    expect(
      screen.getByText(
        /We have not been able to confirm this refund yet\. We are still watching it/
      )
    ).toBeTruthy();
  });

  it("says the state is unknown, in its own words, when the log has nothing", async () => {
    await renderPage({
      order: order({ state: null, stateKnown: false, cancelledBy: null }),
    });

    expect(screen.getByText("We cannot show this order's status.")).toBeTruthy();
    expect(
      screen.getByText(
        "This order was placed before we started keeping its history, so we cannot show its progress on this page."
      )
    ).toBeTruthy();
    // Not a state it does not have: neither voice of a cancellation appears, and
    // neither does the stand-in word the old step bar used.
    expect(screen.queryByText("You cancelled this order.")).toBeNull();
    expect(screen.queryByText("This order was cancelled.")).toBeNull();
    expect(screen.queryByText(/processing/i)).toBeNull();
  });
});

describe("a refund that is owed on an order the fold can say little about", () => {
  // The fold can only reach a refund money state when a refund event exists, and no
  // writer records one yet. So for the commonest refund path in production - placed,
  // paid, cancelled - the state carries no money fact, and a page that suppresses the
  // column-derived refund line whenever `state` exists tells the buyer nothing about
  // a refund that is genuinely owed. This is the case the page's own spec was missing:
  // the fixture built a money state no writer can produce, so it never exercised it.
  const folded = deriveOrderState([
    { seq: 1, kind: "order_placed", actorType: "buyer", data: {} },
    { seq: 2, kind: "payment_settled", actorType: "provider", data: {} },
    { seq: 3, kind: "cancelled", actorType: "buyer", data: {} },
  ])!;

  it("still prints the refund line the columns carry", async () => {
    await renderPage({
      order: order({ state: folded, stateKnown: true, cancelledBy: "buyer", refundStatus: "pending" }),
    });

    expect(folded.moneyState).toBe("paid");
    expect(
      screen.getByText(
        "We have not been able to confirm this refund yet. We are still watching it, and if we cannot confirm it, our team takes it over.",
      ),
    ).toBeTruthy();
  });

  it("does not print it twice when the fold does carry the money fact", async () => {
    const withMoney = deriveOrderState([
      { seq: 1, kind: "order_placed", actorType: "buyer", data: {} },
      { seq: 2, kind: "payment_settled", actorType: "provider", data: {} },
      { seq: 3, kind: "cancelled", actorType: "buyer", data: {} },
      { seq: 4, kind: "refund_committed", actorType: "system", data: {} },
    ])!;

    await renderPage({
      order: order({ state: withMoney, stateKnown: true, cancelledBy: "buyer", refundStatus: "pending" }),
    });

    expect(withMoney.moneyState).toBe("refund_pending");
    expect(
      screen.getAllByText(
        "We have not been able to confirm this refund yet. We are still watching it, and if we cannot confirm it, our team takes it over.",
      ).length,
    ).toBe(1);
  });
});

// The payment block: three selectors and a silence.
//
// It used to print the column - `orderStatusLabel(order.status)` beside a `paid` flag
// read from the same column - while the money line under it read the log, so on a
// drifted row the two adjacent paragraphs contradicted each other. Every sentence here
// is selected by a folded fact, and every case folds the events a writer actually
// records rather than hand-building a state.
describe("the payment block", () => {
  const fold = (events: any[]) => deriveOrderState(events);

  it("says nothing has been charged while the order waits for its payment", async () => {
    await renderPage({
      order: order({
        status: "pending_payment",
        deliveryStatus: "Ordered",
        total: 5000,
        state: fold([{ seq: 1, kind: "order_placed", actorType: "buyer", data: {} }]),
        stateKnown: true,
      }),
    });

    expect(screen.getByText("Nothing has been charged yet.")).toBeTruthy();
    expect(screen.getByText("Order total:")).toBeTruthy();
  });

  it("tells a cash buyer when the money moves, from the log rather than the column", async () => {
    await renderPage({
      order: order({
        status: "Pending",
        paymentMethod: "Cash on Delivery",
        total: 5000,
        state: fold([{ seq: 1, kind: "cod_placed", actorType: "buyer", data: {} }]),
        stateKnown: true,
      }),
    });

    // Once, not twice, and the copy that prints is the one with the figure: the headline's
    // figure-less sentence and the block's are the same statement, so the page keeps the block's
    // and drops the headline's. A text comparison could not do this - the strings differ by the
    // figure - which is why the two are matched by code.
    expect(screen.getAllByText(/You'll pay the courier .* EGP when it arrives\./)).toHaveLength(1);
    expect(screen.queryByText("You pay when it arrives.")).toBeNull();
    expect(screen.getByText("Order total:")).toBeTruthy();
  });

  it("says the shop is working on a paid order that has not shipped, and labels the figure Total Paid", async () => {
    await renderPage({
      order: order({
        status: "Paid",
        deliveryStatus: "Packed",
        // This case is for the ordinary payment sentence, not a missed estimate.
        estimatedDeliveryAt: null,
        total: 5000,
        state: fold([
          { seq: 1, kind: "order_placed", actorType: "buyer", data: {} },
          { seq: 2, kind: "payment_settled", actorType: "provider", data: {} },
          { seq: 3, kind: "packed", actorType: "seller", data: {} },
        ]),
        stateKnown: true,
      }),
    });

    expect(
      screen.getByText("The shop has your payment and is getting the order ready.")
    ).toBeTruthy();
    expect(screen.getByText("Total Paid:")).toBeTruthy();
  });

  it("says nothing of its own once the parcel has left the shop", async () => {
    // "It has left the shop" and "is getting the order ready" together read as a shop
    // preparing a parcel it has already sent. After dispatch the headline and Total
    // Paid carry it, and the block adds nothing.
    await renderPage({
      order: order({
        status: "Paid",
        deliveryStatus: "Shipped",
        total: 5000,
        state: fold([
          { seq: 1, kind: "order_placed", actorType: "buyer", data: {} },
          { seq: 2, kind: "payment_settled", actorType: "provider", data: {} },
          { seq: 3, kind: "shipped", actorType: "seller", data: {} },
        ]),
        stateKnown: true,
      }),
    });

    expect(screen.getByText("It has left the shop.")).toBeTruthy();
    expect(screen.getByText("Total Paid:")).toBeTruthy();
    expect(
      screen.queryByText("The shop has your payment and is getting the order ready.")
    ).toBeNull();
  });

  it("says the order closed without payment, and that nothing was charged", async () => {
    await renderPage({
      order: order({
        status: "abandoned",
        deliveryStatus: "Ordered",
        total: 5000,
        state: fold([
          { seq: 1, kind: "order_placed", actorType: "buyer", data: {} },
          { seq: 2, kind: "payment_abandoned", actorType: "buyer", data: {} },
        ]),
        stateKnown: true,
      }),
    });

    expect(
      screen.getAllByText("This order closed without payment. Nothing was charged.")
    ).toHaveLength(1);
  });

  it("prints the folded refund sentence, not the column's, when the two disagree", async () => {
    // The column says the refund was handed to a person; the log says it is still with
    // the provider. The buyer reads the log, and reads it once.
    await renderPage({
      order: order({
        status: "Cancelled",
        deliveryStatus: "Cancelled",
        refundStatus: "manual",
        total: 5000,
        state: fold([
          { seq: 1, kind: "order_placed", actorType: "buyer", data: {} },
          { seq: 2, kind: "payment_settled", actorType: "provider", data: {} },
          { seq: 3, kind: "cancelled", actorType: "buyer", data: {} },
          { seq: 4, kind: "refund_committed", actorType: "system", data: {} },
        ]),
        stateKnown: true,
      }),
    });

    expect(screen.getByText(/We have not been able to confirm this refund yet/)).toBeTruthy();
    expect(screen.queryByText(/our team pays these back by hand/i)).toBeNull();
  });

  it("says nothing of its own when a refund line is already the answer", async () => {
    await renderPage({
      order: order({
        status: "Cancelled",
        deliveryStatus: "Cancelled",
        refundStatus: "pending",
        total: 5000,
        state: fold([
          { seq: 1, kind: "order_placed", actorType: "buyer", data: {} },
          { seq: 2, kind: "payment_settled", actorType: "provider", data: {} },
          { seq: 3, kind: "cancelled", actorType: "buyer", data: {} },
          { seq: 4, kind: "refund_committed", actorType: "system", data: {} },
        ]),
        stateKnown: true,
      }),
    });

    // The refund line is the money sentence on this screen; a second one beside it
    // would be two voices for one fact.
    expect(screen.queryByText("The shop has your payment and is getting the order ready.")).toBeNull();
    expect(screen.queryByText("Nothing has been charged yet.")).toBeNull();
    expect(screen.getByText(/We have not been able to confirm this refund yet/)).toBeTruthy();
  });
});

// The figures under the payment block, on the page itself.
describe("the money the buyer can add up", () => {
  const fold = (events: any[]) => deriveOrderState(events);

  it("prints the cost and the part that came back, and no third label for the remainder", async () => {
    await renderPage({
      order: order({
        // The column still says Paid: the row was never updated when the money went
        // back. The log says a part of it did, and the block reads the log.
        status: "Paid",
        deliveryStatus: "Delivered",
        total: 5000,
        // The settled column the writer sets in the same call as the event it folded from. The
        // money block reads the row's own figures: a figure taken off the fold would be a second
        // source for the number the sentence beside it already reads from the column, and the two
        // would disagree on exactly the rows where one has caught up and the other has not.
        refundSettledMinor: 15000,
        state: fold([
          { seq: 1, kind: "order_placed", actorType: "buyer", data: {} },
          { seq: 2, kind: "payment_settled", actorType: "provider", data: {} },
          { seq: 3, kind: "refund_settled", actorType: "provider", data: { amountMinor: 15000, full: false } },
        ]),
        stateKnown: true,
      }),
    });

    // The label is the shared rule's now: a refund fact means this order took money, so it reads
    // "Total Paid:" - the block's own relabel to "Order total" was a second rule for the same
    // question, and the module that owns the question answers it the other way.
    expect(screen.getByText("Total Paid:")).toBeTruthy();
    expect(screen.getByText("5,000.00 EGP")).toBeTruthy();
    expect(screen.getByText("Refunded")).toBeTruthy();
    expect(screen.getByText("150.00 EGP")).toBeTruthy();
    // "Remaining" is gone with the rest of the label family: the five lines print what came back
    // and what a person owes, and the order's remainder was a third label for one number.
    expect(screen.queryByText("Remaining")).toBeNull();
    expect(screen.queryByText("Order total:")).toBeNull();
  });

  it("prints no remainder when the whole order came back", async () => {
    await renderPage({
      order: order({
        status: "Cancelled",
        deliveryStatus: "Cancelled",
        total: 5000,
        refundSettledMinor: 500000,
        state: fold([
          { seq: 1, kind: "order_placed", actorType: "buyer", data: {} },
          { seq: 2, kind: "payment_settled", actorType: "provider", data: {} },
          { seq: 3, kind: "cancelled", actorType: "buyer", data: {} },
          { seq: 4, kind: "refund_settled", actorType: "provider", data: { amountMinor: 500000, full: true } },
        ]),
        stateKnown: true,
      }),
    });

    expect(screen.getByText("Refunded")).toBeTruthy();
    expect(screen.queryByText("Remaining")).toBeNull();
    // Paid, and then paid back: the cost line says what the order took, and the refund line under
    // it says what came back. Two facts, and neither contradicts the other.
    expect(screen.getByText("Total Paid:")).toBeTruthy();
  });
});

describe("the cancel itself", () => {
  const fold = (events: any[]) => deriveOrderState(events);

  // Two defects the live verifier found on the stack, both on a cash-on-delivery order
  // with nothing collected: the frame after the cancel still read "Order placed / You pay
  // when it arrives" under a toast saying it was cancelled, and after a reload the payment
  // block still promised a payment on arrival on an order that had been withdrawn.
  const placedCod = [
    { seq: 1, kind: "cod_placed", actorType: "buyer", data: {} },
  ];
  const cancelledCod = [
    ...placedCod,
    { seq: 2, kind: "cancelled", actorType: "buyer", data: {} },
  ];

  it("does not tell a cancelled cash buyer to pay on arrival", async () => {
    await renderPage({
      order: order({
        status: "Cancelled",
        deliveryStatus: "Cancelled",
        paymentMethod: "Cash on Delivery",
        cancelledBy: "buyer",
        state: fold(cancelledCod),
        stateKnown: true,
      }),
    });

    expect(screen.getByText("You cancelled this order.")).toBeTruthy();
    // The sentence is a demand, and the order that made it is gone.
    expect(screen.queryByText("You pay when it arrives.")).toBeNull();
  });

  it("reads the order back after a cancel, so the frame is the server's state and not the row's", async () => {
    const before = order({
      status: "Pending",
      deliveryStatus: "Ordered",
      paymentMethod: "Cash on Delivery",
      state: fold(placedCod),
      stateKnown: true,
    });
    const after = order({
      status: "Cancelled",
      deliveryStatus: "Cancelled",
      paymentMethod: "Cash on Delivery",
      cancelledBy: "buyer",
      state: fold(cancelledCod),
      stateKnown: true,
    });
    let served: any = before;
    getMock.mockImplementation(async (url: string) => {
      if (String(url).includes("/cases/")) {
        throw Object.assign(new Error("no case"), { response: { status: 404 } });
      }
      if (String(url).includes("/help-request/")) {
        return { data: { helpRequest: null, openCase: null, canOpenCase: false } };
      }
      return { data: { order: served } };
    });
    putMock.mockImplementation(async () => {
      // The write lands on the server, and the next read is the truth about it.
      served = after;
      return {
        data: {
          message:
            "Order 64b7f0 was cancelled. Nothing was paid online, so there is nothing to refund and nothing to pay on delivery.",
        },
      };
    });
    const confirmSpy = jest.spyOn(window, "confirm").mockReturnValue(true);

    render(<OrderPage />);
    await waitFor(() => expect(screen.getByText(/Order #/)).toBeTruthy());
    // The frame before the cancel, so the case can see the change it makes. The money block's
    // line carries the figure the courier will collect, and the headline's figure-less copy of
    // the same statement is suppressed beside it.
    expect(screen.getByText(/You'll pay the courier .* EGP when it arrives\./)).toBeTruthy();
    expect(screen.queryByText("You pay when it arrives.")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /Cancel Order/i }));

    await waitFor(() => expect(screen.getByText("You cancelled this order.")).toBeTruthy());
    // The row the page used to patch said "Cancelled" while the state it rendered did
    // not, so the headline kept the word of the state from before the cancel.
    expect(screen.queryByText("Order placed")).toBeNull();
    expect(screen.queryByText("You pay when it arrives.")).toBeNull();
    // And no refund promise: nothing was collected, so there is nothing to refund.
    expect(screen.queryByText(/will still be refunded/i)).toBeNull();
    confirmSpy.mockRestore();
  });
});

// Row 3. The veto lives in the state module, but the buyer's page builds its own view
// (page.tsx:684) rather than rendering the server's headline, so the module taking the column is
// not enough: the page's own call has to pass it, and these two cases are what says so. The first
// reds if the argument is dropped; the second reds if the line is deleted instead.
describe("a refunded order the row says was delivered", () => {
  const refundedFold = (deliveryStatus: string) =>
    state({
      status: "Paid",
      headline: "refunded",
      deliveryStatus,
      moneyState: "refunded",
      refundedMinor: 500000,
    });

  it("does not print the before-delivery sentence over a delivered parcel", async () => {
    // The photographed row: the log's step says "Ordered" because the delivery predates the log,
    // and the column says Delivered because the parcel is in the buyer's hands.
    await renderPage({
      order: order({
        status: "Paid",
        deliveryStatus: "Delivered",
        refundStatus: "refunded",
        state: refundedFold("Ordered"),
        stateKnown: true,
      }),
    });

    expect(screen.queryByText("This order was refunded before it was delivered.")).toBeNull();
  });

  it("still prints it when the row's column does not say delivered", async () => {
    await renderPage({
      order: order({
        status: "Paid",
        deliveryStatus: "Ordered",
        refundStatus: "refunded",
        state: refundedFold("Ordered"),
        stateKnown: true,
      }),
    });

    expect(screen.getByText("This order was refunded before it was delivered.")).toBeTruthy();
  });
});
