/**
 * @jest-environment jsdom
 */
// Two states on the buyer's status card that had no sentence of their own.
//
// Late: an order whose promised date has gone by with the parcel not here. The card printed
// "Estimated delivery: 7 Dec" and a present-tense sentence under it - "the shop is getting
// the order ready" - and nothing said the date had passed, so the page's own date contradicted
// its own reassurance.
//
// Windowless: an order with no estimate and nothing delivered, which is what a seller who only
// moves the status leaves behind. The case window answers null there on purpose, and the page
// printed nothing at all, though the buyer still had one clock: the 180-day limit the gate
// refuses on. Both sentences are pinned here, each with the case that must stay silent.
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
jest.mock("@packages/utils/currency", () => ({
  toMinorUnits: (value: number) => Math.round(Number(value) * 100),
  formatEgp: (value: number) => `${value} EGP`,
}));

const getMock = jest.fn();
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...args: any[]) => getMock(...args) },
}));

import { formatDay } from "@packages/utils/date";
import { deriveOrderState } from "@packages/utils/order-state";
import { orderHeadlineForScreen } from "@packages/utils/order-headline";
import { readHeadlineForOrder } from "@packages/utils/order-headline-for-order";
import OrderPage from "../../apps/user-ui/src/app/(routes)/order/[orderId]/page";

const DAY = 24 * 60 * 60 * 1000;
const yesterday = new Date(Date.now() - 4 * DAY).toISOString();
const tomorrow = new Date(Date.now() + 3 * DAY).toISOString();

const order = (over: Record<string, any> = {}) => ({
  id: "64b7f0f0f0f0f0f0f0f0f0f0",
  paymentMethod: "Credit Card",
  status: "Paid",
  deliveryStatus: "Ordered",
  total: 200,
  items: [],
  createdAt: new Date(Date.now() - 20 * DAY).toISOString(),
  ...over,
});

const paidParcel = (kind: "ordered" | "packed" | "shipped", estimatedDeliveryAt: string) => {
  const state = deriveOrderState(["order_placed", "payment_settled", kind].map((eventKind, i) => ({
    seq: i + 1, kind: eventKind,
  })));
  return order({ estimatedDeliveryAt, deliveryStatus: state?.deliveryStatus, state,
    orderHeadline: orderHeadlineForScreen(state, { paymentMethod: "Credit Card", total: 200 }),
  });
};

const answer = (orderRow: Record<string, any>, help: Record<string, any> = {}) => {
  getMock.mockImplementation(async (url: string) => {
    if (url.includes("help-request")) throw Object.assign(new Error("Case bucket limited"), { response: { status: 429 } });
    const action = help.action ?? (help.openCase || help.helpRequest?.caseOpenedAt ? "view_case" : help.helpRequest ? "view_request"
      : ["Shipped", "Out for Delivery", "Delivered"].includes(orderRow.deliveryStatus) ? "report" : "none");
    return { data: { order: { ...orderRow, orderSupport: {
      action, closesAt: help.closesAt ?? null, refundLimitAt: help.refundLimitAt ?? null,
      sellerNotifiedAt: help.helpRequest?.sellerNotifiedAt ?? null,
      caseUnlockedAt: help.helpRequest?.caseUnlockedAt ?? null,
      // Absent unless a case asks for it, which is the shape a build that predates the field
      // sends: the page has to work either way, so the default here is the old behaviour.
      ...(help.reasonSentence === undefined ? {} : { reasonSentence: help.reasonSentence }),
    } } } };
  });
};

afterEach(cleanup);

// A cancelled order must not print a delivery promise or a step, and the column no longer
// says so: the fold keeps the ending as its own fact and the column keeps the step the parcel
// reached. So this pair is the page's rule, and the second case is what stops the first from
// passing on a page that simply never renders a step.
describe("a cancelled order, once the column stops carrying the ending", () => {
  const cancelledWithStep = (deliveryStatus: string) => {
    const state = deriveOrderState(
      ["order_placed", "payment_settled", deliveryStatus.toLowerCase(), "cancelled"].map((kind, i) => ({
        seq: i + 1,
        kind,
      })) as any,
    );
    return order({
      status: "Cancelled",
      // The step the parcel reached, which the column keeps now.
      deliveryStatus: state?.deliveryStatus,
      estimatedDeliveryAt: new Date(Date.now() + 3 * DAY).toISOString(),
      state,
      orderHeadline: orderHeadlineForScreen(state, { paymentMethod: "Credit Card", total: 200 }),
    });
  };

  it("prints no delivery promise for a cancelled order whose step is still packed", async () => {
    answer(cancelledWithStep("Packed"));
    render(<OrderPage />);

    await waitFor(() => expect(screen.getByTestId("status-block")).toBeTruthy());
    // The promise is not coming, and the page used to stop printing it only because the
    // column said "Cancelled". That is the guard this case holds.
    expect(screen.queryByText(/Estimated delivery/)).toBeNull();
    // And the step itself: a cancelled order does not show where the parcel got to.
    expect(screen.queryByText(/It has left the shop/)).toBeNull();
    expect(screen.queryByText(/Packed/)).toBeNull();
  });

  it("prints no promise for a cancelled row that has no log to fold", async () => {
    // The legacy shape, and the one the old guard could not see: no events, so `order.state` is
    // null, `terminalState` is false, and the only fact left is the status column. Both delivery
    // guards asked the DELIVERY column for "Cancelled" - a lifecycle word no delivery writer ever
    // puts there - so the guard never fired, and this row kept "this order is past the date it was
    // promised" and its estimate under its own cancellation. It reads the axis now, which takes
    // the status column for a row with no log to fold.
    answer(order({
      status: "Cancelled",
      deliveryStatus: "Shipped",
      estimatedDeliveryAt: yesterday,
      state: null,
    }));
    render(<OrderPage />);

    await waitFor(() => expect(screen.getByTestId("status-block")).toBeTruthy());
    expect(screen.queryByTestId("status-late")).toBeNull();
    expect(screen.queryByText(/Estimated delivery/)).toBeNull();
  });

  it("still prints the step for the same order while it is moving", async () => {
    const moving = paidParcel("shipped", new Date(Date.now() + 3 * DAY).toISOString());
    answer(moving);
    render(<OrderPage />);

    await waitFor(() => expect(screen.getByTestId("status-block")).toBeTruthy());
    expect(screen.getByText(/Estimated delivery/)).toBeTruthy();
    expect(screen.getByText(/It has left the shop/)).toBeTruthy();
  });
});

describe("an order whose promised date has gone by", () => {
  it.each(["ordered", "packed"] as const)("puts the missed date in the heading for a late %s parcel", async (kind) => {
    answer(paidParcel(kind, yesterday));
    render(<OrderPage />);

    const sentence = await screen.findByTestId("order-headline-sentence");
    expect(sentence.textContent).toBe("This order is past its estimated delivery date and has not shipped yet.");
    expect(screen.queryByText(/getting the order ready/)).toBeNull();
    expect(screen.queryByTestId("status-late")).toBeNull();
    expect(screen.getByText(/Estimated delivery was/)).toBeTruthy();
  });

  it("keeps Shipped and the carrier line when a late parcel is moving", async () => {
    answer(paidParcel("shipped", yesterday));
    render(<OrderPage />);

    const sentence = await screen.findByTestId("order-headline-sentence");
    expect(screen.getByText("Shipped")).toBeTruthy();
    expect(sentence.textContent).toBe("It has left the shop.");
    expect(screen.getByTestId("status-late").textContent).toContain("with the carrier");
  });

  it("leaves the ordinary headline alone while the promise still stands", async () => {
    answer(paidParcel("ordered", tomorrow));
    render(<OrderPage />);

    const sentence = await screen.findByTestId("order-headline-sentence");
    expect(screen.getByText("Order placed")).toBeTruthy();
    expect(sentence.textContent).toBe("The shop has your payment and is getting the order ready.");
    expect(screen.getByText(/Estimated delivery:/)).toBeTruthy();
    expect(screen.queryByTestId("status-late")).toBeNull();
  });

});

describe("the case deadline when there is no window to count", () => {
  it("names the 180-day limit, because it is the only clock running", async () => {
    const limit = new Date(Date.now() + 40 * DAY).toISOString();
    answer(order({ estimatedDeliveryAt: null }), {
      // The line renders beside an existing ask, which is the state on this page where a
      // buyer reads the deadline: before that the case screen is where it lives.
      helpRequest: { id: "h1", createdAt: "2026-12-01T10:00:00Z", caseOpenedAt: null },
      closesAt: null,
      refundLimitAt: limit,
    });
    render(<OrderPage />);

    // The fixture, said plainly because the first version of this comment described a different
    // one: the order has NO estimate and nothing delivered (deliveryStatus "Ordered"), and an
    // ask exists. The ask is what makes closesAt null here, and the absence of a date is what
    // makes refundLimitAt the only clock - so this state is the windowless one, not a delivered
    // order with a spent window. The sentence therefore names the 180-day limit and claims
    // nothing about a delivery date, which is the part that used to be wrong on the screen
    // where closesAt was null for the other reason.
    await waitFor(() =>
      expect(screen.getByText(/180 days after you ordered/)).toBeTruthy(),
    );
    const sentence = screen.getByText(/180 days after you ordered/).textContent ?? "";
    expect(sentence).toContain("A case can be opened until");
    expect(sentence).not.toContain("no delivery date");
    expect(screen.queryByText(/no delivery date to count a window from/)).toBeNull();
    expect(screen.queryByText(/The last day to open one/)).toBeNull();
  });

  it("says the window is running when nothing is delivered, and offers the seller", async () => {
    // The state the block rendered nothing in: no estimate, nothing delivered, nothing asked.
    // The 180-day clock from the order's own date is running, and both of the block's
    // conditions require "Delivered", so a buyer saw neither a deadline nor a control. The
    // action offered is the message-the-seller path, not a report, because a not-received
    // case is refused until the order has a delivery date.
    const limit = new Date(Date.now() + 40 * DAY).toISOString();
    answer(order({ deliveryStatus: "Ordered", estimatedDeliveryAt: null }), {
      closesAt: null,
      refundLimitAt: limit,
    });
    render(<OrderPage />);

    await waitFor(() =>
      expect(screen.getByText(/You can message the seller about this order at any time/)).toBeTruthy(),
    );
    // And no date anywhere in it: messaging has no window - createHelpRequest refuses on the
    // order's own state and never reads refundLimitAt - so a date here would be a deadline the
    // enabled button beside it does not have. This is the assertion that would have caught the
    // sentence this case used to hold.
    expect(screen.queryByText(/180 days after you ordered/)).toBeNull();
    // Scoped to the seller sentence rather than to the word "until": the note below it
    // legitimately says "a case cannot open until this order has a delivery date", which is a
    // condition and not a deadline.
    expect(screen.queryByText(/about this order until/)).toBeNull();
    // The control that works, and the sentence that says why it is not a case.
    expect(screen.getByRole("button", { name: "Message the seller" })).toBeTruthy();
    expect(screen.getByText(/A case cannot open until this order has a delivery date/)).toBeTruthy();
    // And not the one that would be refused.
    expect(screen.queryByRole("button", { name: /there's a problem/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /hasn't arrived/i })).toBeNull();
  });

  it("keeps the window's own sentence when the rule found a window", async () => {
    const closes = new Date(Date.now() + 10 * DAY).toISOString();
    answer(order({ estimatedDeliveryAt: tomorrow }), {
      helpRequest: { id: "h1", createdAt: "2026-12-01T10:00:00Z", caseOpenedAt: null },
      closesAt: closes,
      refundLimitAt: null,
    });
    render(<OrderPage />);

    await waitFor(() => expect(screen.getByText(/The last day to open one is/)).toBeTruthy());
    expect(screen.queryByText(/no delivery date to count a window from/)).toBeNull();
  });
});

describe("the day the promise falls on", () => {
  // The estimate is stored at midday UTC - 14:00 Cairo - and the day it prints is Cairo's. The
  // case used to run one instant, 15:00Z, and it was named "at any hour of it": a regression to a
  // UTC day end (23:59Z) instead of Cairo's (21:59:59.999Z in December) passed it, because at 15:00Z
  // the two boundaries answer the same thing. The hours below are the ones that can tell them apart.
  it.each([
    ["15:00Z, the middle of the afternoon", "2026-12-12T15:00:00Z", "2026-12-12T12:00:00Z"],
    ["21:30Z, half an hour before a winter day ends", "2026-12-12T21:30:00Z", "2026-12-12T12:00:00Z"],
    // July, when Cairo is UTC+3 rather than +2, so the same civil day ends an hour earlier in UTC:
    // 20:59:59.999Z. The window is read from the timezone database rather than from a fixed offset,
    // and this hour is the one that would catch a hardcoded +2 - it is before the summer boundary
    // and after nothing.
    ["20:30Z in July, half an hour before a summer day ends", "2026-07-15T20:30:00Z", "2026-07-15T12:00:00Z"],
  ])("is not late on its own day, at %s", async (_label, nowIso, estimateIso) => {
    // Comparing the stored instant said the promise had gone by while the card was printing that
    // same day: the mistake `caseWindowClosesAt` documents for the case window, made one screen
    // over. The tense and the amber line both read the end of the printed day now.
    jest.useFakeTimers();
    jest.setSystemTime(new Date(nowIso));
    try {
      answer(order({ estimatedDeliveryAt: estimateIso }));
      render(<OrderPage />);
      await waitFor(() => expect(screen.getByText(/Estimated delivery:/)).toBeTruthy());
      expect(screen.queryByTestId("status-late")).toBeNull();
      // And the promise is still in the present tense, because it has not gone by.
      expect(screen.queryByText(/Estimated delivery was/)).toBeNull();
    } finally {
      jest.useRealTimers();
    }
  });

  it.each([
    // 01:30 on the 13th in Cairo, and still the 12th in UTC: the day the promise falls on is the
    // buyer's, so the amber line appears while a UTC day end would still be calling it today.
    ["winter", "2026-12-12T23:30:00Z", "2026-12-12T12:00:00Z"],
    // The same half-hour-after-midnight in July is 21:30Z, because Cairo is an hour further ahead.
    // A hardcoded +2 would put this row still inside the promise day and keep it clean.
    ["summer", "2026-07-15T21:30:00Z", "2026-07-15T12:00:00Z"],
  ])("is late once Cairo's day ends, in %s", async (_season, nowIso, estimateIso) => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date(nowIso));
    try {
      answer(order({ estimatedDeliveryAt: estimateIso }));
      render(<OrderPage />);
      const late = await screen.findByTestId("status-late");
      expect(late.textContent).toContain("has not shipped it yet");
      expect(screen.getByText(/Estimated delivery was/)).toBeTruthy();
    } finally {
      jest.useRealTimers();
    }
  });
});

describe("the deadline before the buyer has asked", () => {
  it("prints the date on a delivered order with no ask and no case, before any click", async () => {
    // The state the code's own comment names: "a buyer who has not messaged the seller yet is
    // the one who most needs the date". Both render sites needed a request or an open form, so
    // the sentence was computed, correct, in the page's own state, and drawn nowhere. A case
    // that clicked "There's a problem" first would have passed the broken version.
    const closes = new Date(Date.now() + 10 * DAY).toISOString();
    answer(
      order({ estimatedDeliveryAt: tomorrow, deliveryStatus: "Delivered" }),
      { closesAt: closes, refundLimitAt: null },
    );
    render(<OrderPage />);

    await waitFor(() => expect(screen.getByText(/The last day to open one is/)).toBeTruthy());
    expect(screen.getAllByText(/The last day to open one is/)).toHaveLength(1);
  });

  it("does not print it twice once the ask form is open", async () => {
    const closes = new Date(Date.now() + 10 * DAY).toISOString();
    answer(
      order({ estimatedDeliveryAt: tomorrow, deliveryStatus: "Delivered" }),
      { closesAt: closes, refundLimitAt: null },
    );
    render(<OrderPage />);

    await waitFor(() => expect(screen.getByText(/The last day to open one is/)).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: /there's a problem/i }));
    await waitFor(() => expect(screen.getByLabelText(/what went wrong/i)).toBeTruthy());
    expect(screen.getAllByText(/The last day to open one is/)).toHaveLength(1);
  });
});

describe("a late order that also has a case", () => {
  it("keeps the late headline and the case control, one below the other", async () => {
    // #1597's sentence answers where the parcel is; the support summary answers what is
    // happening about the problem the buyer raised. A late, unshipped order with a case is
    // both facts at once, so neither may replace the other: the headline stays exactly as
    // it landed, and the case control is drawn as its own element below it.
    answer(paidParcel("ordered", yesterday), { helpRequest: { caseOpenedAt: "2026-12-05T10:00:00Z" } });
    render(<OrderPage />);

    await waitFor(() =>
      expect(screen.getByTestId("order-headline-sentence").textContent).toBe(
        "This order is past its estimated delivery date and has not shipped yet.",
      )
    );
    const link = await screen.findByRole("link", { name: "See your case" });
    // Below the headline in the document, not in place of it.
    const headline = screen.getByTestId("order-headline-sentence");
    expect(headline.compareDocumentPosition(link) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // And the support element does not say where the parcel is.
    expect(link.parentElement?.parentElement?.textContent ?? "").not.toMatch(/has not shipped yet|estimated delivery date/i);
    // No second invitation over the case that already exists.
    expect(screen.queryByRole("button", { name: /there's a problem|it hasn't arrived/i })).toBeNull();
  });
});

describe("a legacy order the fold cannot answer", () => {
  // The row the live pass found: no log, so the headline used to open "We cannot show this
  // order's status", and the box then printed the late line from the row's own column - one
  // answer too many, inside one box, on the only row where the buyer had nothing else.
  // No `state`, and the headline is what the service now sends for that row: the reader's
  // answer for a fold with nothing in it, given the row's own delivery column. Building it
  // through the reader rather than typing it keeps this a render case: the rule itself is
  // pinned by the reader's own cases and by the list handler's.
  const legacy = (over: Record<string, any> = {}) => {
    const deliveryStatus = "deliveryStatus" in over ? over.deliveryStatus : "Shipped";
    return order({
      deliveryStatus,
      estimatedDeliveryAt: yesterday,
      orderHeadline: orderHeadlineForScreen(null, { paymentMethod: "Credit Card", total: 200 }, {}, { deliveryStatus }),
      ...over,
    });
  };

  // The two columns can disagree on a row with no log, and the page has to pick one. ORD-9502579 is
  // the row where it picked wrong: status Cancelled, delivery column still Shipped, so the box
  // printed "Shipped" directly above "This order was cancelled". These two cases serve the headline
  // the service now sends for each shape - built through the reader, so the render case covers the
  // wiring rather than a hand-typed payload - and ORD-1048 is the control that must not move.
  const recordHeadline = (row: Record<string, any>) =>
    readHeadlineForOrder(row as never, null, null, false, undefined, "buyer");

  it("prints the status column's ending on a cancelled row whose delivery column still says Shipped", async () => {
    const row = { status: "Cancelled", deliveryStatus: "Shipped", paymentMethod: "Credit Card", total: 200 };
    answer(order({ ...row, estimatedDeliveryAt: yesterday, state: null, orderHeadline: recordHeadline(row) }));
    render(<OrderPage />);

    const block = await screen.findByTestId("status-block");
    expect(block.textContent).toContain("Cancelled");
    // The sentence under it is the page's limit sentence, not the record sentence: "this is the step
    // its record shows" would call a cancellation a step, which is the contradiction this cut is
    // about, one line quieter.
    expect(block.textContent).toContain("we cannot show its progress on this page");
    expect(block.textContent).not.toContain("this is the step its record shows");
    // The contradiction the row shipped with: the step above its own cancellation.
    expect(block.textContent).not.toContain("Shipped");
    expect(screen.queryByText(/It has left the shop/)).toBeNull();
    // And nothing on the row still promises a delivery or calls it late.
    expect(screen.queryByText(/Estimated delivery/)).toBeNull();
    expect(screen.queryByTestId("status-late")).toBeNull();
  });

  it("keeps the step, the missed date and the estimate on the paid control row", async () => {
    // ORD-1048: same no-log shape, status Paid. Nothing about a paid order's record changed in this
    // cut, so all three readings stay - the step the record has, the date that has gone by, and the
    // promise under it.
    const row = { status: "Paid", deliveryStatus: "Shipped", paymentMethod: "Credit Card", total: 200 };
    answer(order({ ...row, estimatedDeliveryAt: yesterday, state: null, orderHeadline: recordHeadline(row) }));
    render(<OrderPage />);

    const block = await screen.findByTestId("status-block");
    expect(block.textContent).toContain("Shipped");
    const late = await screen.findByTestId("status-late");
    expect(late.textContent).toContain("with the carrier");
    expect(screen.getByText(/Estimated delivery/)).toBeTruthy();
  });

  it("says the step the record has, and says it is the record and not the progress", async () => {
    answer(legacy());
    render(<OrderPage />);

    const block = await screen.findByTestId("status-block");
    expect(block.textContent).toContain("Shipped");
    expect(block.textContent).toContain("This order is from before we started keeping its history, so this is the step its record shows rather than its progress.");
    // The box no longer disclaims knowledge of the subject it then states.
    expect(block.textContent).not.toContain("We cannot show this order's status.");
    expect(block.textContent).not.toContain("cannot show its progress");
  });

  it("keeps the missed date outside the box, where it is a fact about the calendar", async () => {
    answer(legacy());
    render(<OrderPage />);

    const block = await screen.findByTestId("status-block");
    const late = await screen.findByTestId("status-late");
    expect(late.textContent).toContain("with the carrier");
    // Outside the box: the box states the order's state, the late line states the clock, and
    // a box that qualified its knowledge must not contain the sentence it then asserted.
    expect(block.contains(late)).toBe(false);
  });

  it("keeps the unavailable constant for a row whose column says nothing either", async () => {
    answer(legacy({ deliveryStatus: null, estimatedDeliveryAt: null }));
    render(<OrderPage />);

    const block = await screen.findByTestId("status-block");
    expect(block.textContent).toContain("We cannot show this order's status.");
    // Nothing to be late: no estimate, so no clock and no line.
    expect(screen.queryByTestId("status-late")).toBeNull();
  });

  it("says nothing about shipping on a late row whose record says nothing at all", async () => {
    // The row the UI reviewer drove: a null delivery column with a promise that has gone by. The
    // box says the page cannot show the order's status, and sixteen pixels below it the amber line
    // said "the shop has not shipped it yet" - a shipping fact produced by the same page that had
    // just disclaimed it. A null column is the absence of a record, not a record of absence, so the
    // unshipped arm stays silent and the row is left with the box's own sentence.
    answer(legacy({ deliveryStatus: null, estimatedDeliveryAt: yesterday }));
    render(<OrderPage />);

    const block = await screen.findByTestId("status-block");
    expect(block.textContent).toContain("We cannot show this order's status.");
    expect(screen.queryByTestId("status-late")).toBeNull();
    expect(screen.queryByText(/has not shipped it yet/)).toBeNull();
  });

  it("keeps the unshipped sentence on a late row whose column is the only record it has", async () => {
    // The other half of the predicate, and the half a legacy row depends on: no fold at all, so
    // the column is the only record there is. A column saying Ordered is a record of absence, and
    // the line must speak on it - with the column half gone, this row would go silent exactly like
    // the null one the case above is about, and a buyer whose parcel has not left would be told
    // nothing.
    answer(legacy({ deliveryStatus: "Ordered" }));
    render(<OrderPage />);

    const late = await screen.findByTestId("status-late");
    expect(late.textContent).toContain("has not shipped it yet");
    expect(screen.getByTestId("status-block").contains(late)).toBe(false);
  });

  it("keeps the unshipped sentence on a late row whose fold is the only record it has", async () => {
    // The mirror of the two cases above: the fold says the parcel has not left and the column is
    // empty. The sentence renders in the HEADLINE here rather than the late line, because the
    // headline arm needs a non-null late line and this arm is what makes it non-null on a row with
    // no column - so removing the fold half tells the buyer nothing at all on a row the fold says
    // has not left.
    //
    // Reachability, stated rather than assumed: I cannot point at a live order with delivery events
    // and a null deliveryStatus, so this shape is not proved reachable today. What is proved live is
    // its sibling - ORD-9301981 carries a refund_settled event with both refund columns empty - so a
    // row whose log speaks and whose columns are silent is a shape this database produces. The case
    // pins the branch anyway: a branch with a defined behaviour is a decision, and this is where it
    // is written down.
    const state = deriveOrderState(["order_placed", "payment_settled"].map((kind, i) => ({ seq: i + 1, kind })));
    answer(order({
      deliveryStatus: null,
      estimatedDeliveryAt: yesterday,
      state,
      orderHeadline: orderHeadlineForScreen(state, { paymentMethod: "Credit Card", total: 200 }),
    }));
    render(<OrderPage />);

    const sentence = await screen.findByTestId("order-headline-sentence");
    expect(sentence.textContent).toBe("This order is past its estimated delivery date and has not shipped yet.");
    expect(screen.queryByText(/has not shipped it yet\.$/)).toBeNull();
  });

  it("leaves a row with a log exactly as it was", async () => {
    answer(paidParcel("shipped", yesterday));
    render(<OrderPage />);

    const block = await screen.findByTestId("status-block");
    expect(block.textContent).toContain("It has left the shop.");
    expect(block.textContent).not.toContain("from before we started keeping its history");
    expect(screen.getByTestId("status-late").textContent).toContain("with the carrier");
  });
});

// The arm that offers "Message the seller" prints a sentence about why it is not a case. It used
// to print one sentence on a condition with no delivery-date term in it, so five of the six states
// that reach it were told something false - and on the closed window it replaced the deadline line
// that would have told the buyer their window had shut.
//
// The refusal now comes from the service, in the words of the function that would refuse the case.
// These cases are one per reason that can arrive, the absence a build without the field sends, and
// the window arm, which stays the page's because the deadline is the page's to compute.
describe("the reason a case cannot open, said in its own words", () => {
  const LIMIT = new Date(Date.now() + 40 * DAY).toISOString();
  const windowless = (help: Record<string, any> = {}) =>
    answer(order({ deliveryStatus: "Ordered", estimatedDeliveryAt: null }), {
      closesAt: null,
      refundLimitAt: LIMIT,
      ...help,
    });

  const CASES: [string, string][] = [
    ["cancelled", "This order was cancelled, so there is nothing to claim for."],
    ["disputed", "This order is being disputed with the bank, so a case cannot open on it."],
    ["owed", "This order has a refund still to be paid by hand, so a case cannot open on it."],
    ["refunded", "This order has already been refunded, so there is nothing left to claim."],
  ];

  it.each(CASES)("prints the service's own sentence for %s", async (_reason, sentence) => {
    windowless({ reasonSentence: sentence });
    render(<OrderPage />);

    await waitFor(() => expect(screen.getByText(sentence)).toBeTruthy());
    // And not the sentence that was true of only one of the six arms.
    expect(screen.queryByText(/cannot open until this order has a delivery date/)).toBeNull();
  });

  it("falls back to the delivery-date sentence when the service sends no reason", async () => {
    // The absence case, and the one state the old sentence was ever true in: no date at all.
    // It is also what a page deployed against a build that predates the field does, so this is
    // the deploy-order guard rather than a case about this cut.
    windowless();
    render(<OrderPage />);

    await waitFor(() =>
      expect(screen.getByText(/cannot open until this order has a delivery date/)).toBeTruthy(),
    );
  });

  it("keeps the deadline line on a closed window, and says nothing about a delivery date", async () => {
    answer(order({ deliveryStatus: "Ordered", estimatedDeliveryAt: null }), {
      closesAt: new Date(Date.now() - 4 * DAY).toISOString(),
      refundLimitAt: LIMIT,
    });
    render(<OrderPage />);

    // The line that tells the buyer their window has shut, which the false sentence replaced.
    await waitFor(() => expect(screen.getByText(/The last day to open one was/)).toBeTruthy());
    expect(screen.queryByText(/cannot open until this order has a delivery date/)).toBeNull();
  });

  it("still prints a refusal the service sends beside a closed window", async () => {
    // Two deciders on one screen, and it is stated rather than tidied: the window is the page's
    // because the deadline is, and the order's own state is the service's. Both are true here.
    const sentence = "This order was cancelled, so there is nothing to claim for.";
    answer(order({ deliveryStatus: "Ordered", estimatedDeliveryAt: null }), {
      closesAt: new Date(Date.now() - 4 * DAY).toISOString(),
      refundLimitAt: LIMIT,
      reasonSentence: sentence,
    });
    render(<OrderPage />);

    await waitFor(() => expect(screen.getByText(/The last day to open one was/)).toBeTruthy());
    expect(screen.getByText(sentence)).toBeTruthy();
  });
});

// The last of the causes that reach the message-the-seller arm: an order that carries a delivery
// date. The sentence there said the order had no delivery date, four lines under a line printing
// one, and the arm was left in place because the only case over it builds a row with no estimate.
// Two more arms reach the same sentence and are answered here as well: the 180-day refund limit,
// which is a second clock the page never tested, and a delivery problem the buyer already
// reported, which the banner below states in full.
describe("the reason a case cannot open when the row has a date, or a clock has run out", () => {
  const LIMIT = new Date(Date.now() + 40 * DAY).toISOString();
  const promise = new Date(Date.now() + 3 * DAY).toISOString();

  it("names the date the row has instead of saying it has none", async () => {
    answer(paidParcel("ordered", promise), { closesAt: null, refundLimitAt: LIMIT });
    render(<OrderPage />);

    await waitFor(() =>
      expect(screen.getByText(/opens 48 hours after you message the seller, or on/)).toBeTruthy(),
    );
    const sentence = screen.getByText(/opens 48 hours after you message the seller, or on/).textContent ?? "";
    // The date, in the words the delivery line above prints it in, and the rule's own two halves.
    expect(sentence).toContain(formatDay(promise));
    expect(sentence).toContain("whichever is later");
    // The claim the page contradicted four lines up is gone.
    expect(screen.queryByText(/cannot open until this order has a delivery date/)).toBeNull();
    // And the line it contradicted is still there, so the two now agree.
    expect(screen.getByText(/Estimated delivery:/)).toBeTruthy();
  });

  it("says the 180-day limit is what closed it when the return window never opened", async () => {
    // The clock the page did not test: no closesAt to compute, and a limit that has gone by. The
    // case route refuses on past_refund_limit here, so the delivery-date sentence was false and
    // the deadline line that names the date was never drawn.
    answer(order({ deliveryStatus: "Ordered", estimatedDeliveryAt: null }), {
      closesAt: null,
      refundLimitAt: new Date(Date.now() - 4 * DAY).toISOString(),
    });
    render(<OrderPage />);

    await waitFor(() => expect(screen.getByText(/A case could be opened until/)).toBeTruthy());
    expect(screen.queryByText(/cannot open until this order has a delivery date/)).toBeNull();
    expect(screen.queryByText(/opens 48 hours after you message the seller/)).toBeNull();
  });

  it("leaves a reported delivery problem to the banner, rather than naming a date it has", async () => {
    answer(
      order({
        paymentMethod: "Cash on Delivery",
        status: "Pending",
        deliveryStatus: "Delivered",
        deliveryDisputedAt: new Date().toISOString(),
        estimatedDeliveryAt: promise,
      }),
      // The service's action for this row: mayReport is false on a reported delivery dispute.
      { action: "none", closesAt: null, refundLimitAt: LIMIT },
    );
    render(<OrderPage />);

    await waitFor(() =>
      expect(screen.getByText(/You reported a problem with this delivery/)).toBeTruthy(),
    );
    expect(screen.queryByText(/cannot open until this order has a delivery date/)).toBeNull();
    expect(screen.queryByText(/opens 48 hours after you message the seller/)).toBeNull();
  });
});
