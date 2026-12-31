/**
 * @jest-environment jsdom
 */
// The reconciliation queue screen, rendered.
//
// The five things an admin scanning twenty rows got wrong were all things the
// screen said, so they are asserted on the rendered output rather than on the
// source: the action's label, the order reference being a way to reach the order,
// the default reason not filling a column, the payment method in words, and an
// empty queue not drawn as a table with a pager.
import { render, screen, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { hrefIsServed } from "@packages/utils/spec-tree";
import { join } from "path";

const ADMIN_APP = join(__dirname, "../../apps/admin-ui/src/app");

jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: {
    get: jest.fn(),
    post: jest.fn(),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));

import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";
import {
  COMPLETION_REFUSED_RECONCILIATION_REASON,
  DEFAULT_RECONCILIATION_REASON,
  DISPUTE_RECONCILIATION_REASON,
  LOST_CLAIM_RECONCILIATION_REASON,
  PAYMENT_UNCONFIRMED_AT_EXPIRY_REASON,
  PROVIDER_UNREACHABLE_AT_EXPIRY_REASON,
} from "@packages/utils/reconciliation-reason";
import ReconciliationQueuePage, {
  decisionOwedSentence,
} from "../../apps/admin-ui/src/app/dashboard/reconciliation/page";
import { recordRefusalForQueue } from "../../apps/order-service/src/utils/reconciliation-money";

const http = axiosInstance as any;

const row = (over: Record<string, any> = {}) => ({
  id: "ord_01HZX9ABCDEFGH",
  status: "paid",
  total: 487,
  paymentMethod: "card",
    // Both columns the queue selects, null because no refund is recorded: a fixture
  // that omits them is a shape the server does not send, and the screen reads absence
  // as a figure it could not read.
  refundedMinor: null,
  refundSettledMinor: null,
needsReconciliationAt: new Date(Date.now() - 3 * 3_600_000).toISOString(),
  reconciliationReason: DEFAULT_RECONCILIATION_REASON,
  createdAt: new Date().toISOString(),
  user: { id: "u1", name: "Nour Hassan" },
  shop: { id: "s1", name: "Cairo Bazaar" },
  ...over,
});

// The server sends the refusal with the row (`recordRefusal`), computed by its own function. The
// fixture goes through the same function rather than hand-writing a sentence: a hand-written one
// would be a second copy of the copy, and this spec's point is that the screen prints the one
// computation instead of making its own (row 2233).
const respondWith = (orders: any[], total = orders.length) =>
  http.get.mockResolvedValue({
    data: {
      success: true,
      orders: orders.map((order) => ({ ...order, recordRefusal: recordRefusalForQueue(order) })),
      total,
      totalPages: Math.max(1, Math.ceil(total / 20)),
    },
  });

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

describe("the reconciliation queue screen", () => {
  it("labels the action as completing the order, not clearing it", async () => {
    respondWith([row()]);
    render(<ReconciliationQueuePage />);

    await waitFor(() =>
      expect(screen.getByText("Complete order")).toBeTruthy(),
    );
    // "Clear" read as dismiss or acknowledge on a control that completes an order.
    expect(screen.queryByText("Clear")).toBeNull();
  });

  it("makes the order reference a way to reach the order", async () => {
    respondWith([row()]);
    render(<ReconciliationQueuePage />);

    // The row has no number in this fixture, so the reference is the shared helper's fallback:
    // a "#" and the six characters in upper case, the same word the buyer's page prints for it.
    // This screen printed the bare fragment before the numbers existed and the helper landed.
    const link = await waitFor(() =>
      screen.getByRole("link", { name: `#${row().id.slice(-6).toUpperCase()}` }),
    );
    expect(link.getAttribute("href")).toBe("/order/ord_01HZX9ABCDEFGH");
    expect(hrefIsServed(ADMIN_APP, link.getAttribute("href"))).toBe(true);
  });

  it("does not print the default reason on every row, and prints a row's own", async () => {
    respondWith([
      row(),
      row({
        id: "ord_01HZX9SECOND1",
        reconciliationReason: "Buyer asked us to hold the units.",
      }),
    ]);
    render(<ReconciliationQueuePage />);

    await waitFor(() =>
      expect(
        screen.getByText("Buyer asked us to hold the units."),
      ).toBeTruthy(),
    );
    expect(screen.queryByText(DEFAULT_RECONCILIATION_REASON)).toBeNull();
    // The default explanation is still on the page, in the header copy.
    expect(screen.getByText(/A payment landed on these orders/)).toBeTruthy();
  });

  it("prints nothing for a stranded payment whose sentence was edited", async () => {
    // Row 1189. This family's suppression compared the words, so an edit to the sentence
    // put the paragraph back in the column on a row that still meant a payment landed on
    // it. The kind decides now, the same way it does for the two families above.
    const edited = "An older wording of the same fact.";
    respondWith([
      row({ reconciliationKind: "stranded_payment", reconciliationReason: edited }),
    ]);
    render(<ReconciliationQueuePage />);

    await waitFor(() => expect(screen.getByText("Complete order")).toBeTruthy());
    expect(screen.queryByText(edited)).toBeNull();
    expect(screen.queryByText(DEFAULT_RECONCILIATION_REASON)).toBeNull();
  });

  it("prints the payment method in words", async () => {
    respondWith([
      row(),
      row({ id: "ord_01HZX9CASH22", paymentMethod: "cash" }),
      row({ id: "ord_01HZX9COD333", paymentMethod: "Cash on Delivery" }),
    ]);
    render(<ReconciliationQueuePage />);

    await waitFor(() => expect(screen.getByText("Card")).toBeTruthy());
    // Both spellings of cash, one label.
    expect(screen.getAllByText("Cash on delivery")).toHaveLength(2);
    expect(screen.queryByText("card")).toBeNull();
    expect(screen.queryByText("cash")).toBeNull();
    // A method that wraps makes its row taller than the one above it, and this is
    // a queue a person scans down a column.
    expect(String(screen.getAllByText("Cash on delivery")[0].className).split(/\s+/)).toContain("whitespace-nowrap");
  });

  it("says an unrecorded rail is not recorded, rather than showing a dash or a card", async () => {
    // The row where an admin decides what money moved. A dash reads as "no method"; the defect
    // this pins is the other answer, a fallback that called every unrecorded rail a card.
    respondWith([row({ id: "ord_01HZX9NORAILL", paymentMethod: null })]);
    render(<ReconciliationQueuePage />);

    await waitFor(() => expect(screen.getByText("Not recorded")).toBeTruthy());
    expect(screen.queryByText("Card")).toBeNull();
    expect(screen.queryByText("-")).toBeNull();
  });

  it("does not wrap the action label, and keeps the waiting column in one convention", async () => {
    const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000).toISOString();
    respondWith([
      row({ id: "ord_01HZX9RECENT",       // Both columns the queue selects, null because no refund is recorded: a fixture
      // that omits them is a shape the server does not send, and the screen reads absence
      // as a figure it could not read.
      refundedMinor: null,
      refundSettledMinor: null,
needsReconciliationAt: hoursAgo(7) }),
      row({ id: "ord_01HZX9TWODAYS",       // Both columns the queue selects, null because no refund is recorded: a fixture
      // that omits them is a shape the server does not send, and the screen reads absence
      // as a figure it could not read.
      refundedMinor: null,
      refundSettledMinor: null,
needsReconciliationAt: hoursAgo(24 * 2 + 11) }),
      row({ id: "ord_01HZX9OLDONE",       // Both columns the queue selects, null because no refund is recorded: a fixture
      // that omits them is a shape the server does not send, and the screen reads absence
      // as a figure it could not read.
      refundedMinor: null,
      refundSettledMinor: null,
needsReconciliationAt: hoursAgo(24 * 8) }),
    ]);
    render(<ReconciliationQueuePage />);

    const button = await waitFor(() => screen.getAllByRole("button", { name: /Complete order/ })[0]);
    // The label wrapped onto two lines in every row at 1440, which made each row
    // taller and read as "Complete / order".
    expect(String(button.className).split(/\s+/)).toContain("whitespace-nowrap");
    // Outline by default, solid on hover and focus: twenty black buttons were the
    // loudest thing on the page while the column it is sorted by was the quietest.
    expect(String(button.className).split(/\s+/)).toContain("border-gray-300");
    expect(String(button.className).split(/\s+/)).toContain("hover:bg-gray-900");

    // One family, largest unit first, no division for the reader.
    expect(screen.getByText("7 h")).toBeTruthy();
    expect(screen.getByText("2 d 11 h")).toBeTruthy();
    expect(screen.getByText("8 d")).toBeTruthy();
    expect(screen.queryByText("7h")).toBeNull();
    expect(screen.queryByText("8 days")).toBeNull();
    // The oldest row is a shade darker; the seven-hour one is not.
    expect(String(screen.getByText("8 d").className).split(/\s+/)).toContain("text-gray-900");
    expect(String(screen.getByText("7 h").className).split(/\s+/)).toContain("text-gray-600");
    // "5 d 20 h" wrapped and left a lone "h" on its own line at the column's
    // width, and the digits have to line up down the column.
    expect(String(screen.getByText("2 d 11 h").className).split(/\s+/)).toContain("whitespace-nowrap");
    expect(String(screen.getByText("2 d 11 h").className).split(/\s+/)).toContain("tabular-nums");
  });

  it("makes the order reference usable: full id on hover, a copy control, and the order's date", async () => {
    respondWith([row({ createdAt: "2026-12-02T10:00:00Z" })]);
    render(<ReconciliationQueuePage />);

    const link = await waitFor(() =>
      screen.getByRole("link", { name: `#${row().id.slice(-6).toUpperCase()}` }),
    );
    expect(link.getAttribute("title")).toBe(row().id);
    expect(
      screen.getByRole("button", { name: `Copy the full order id (${row().id})` }),
    ).toBeTruthy();
    // So an admin on the phone can say "the order from 2 December, DEFGHI".
    expect(screen.getByText("2 December")).toBeTruthy();
  });

  it("shows the whole shop name, wrapped, with the whole of it on hover too", async () => {
    // Row 1260 changed this cell's job. It used to be capped at 8rem and cut off with the
    // tail in a title attribute, which was right while the table had to fit a 632px card.
    // The table now appears only above 1440, and there the cut was costing the row its
    // identity: "Heliopolis L..." on the width where the table is at its best. Measured at a
    // 1440 viewport with a 24-character shop and a 27-character buyer: uncapped, the table is
    // 1031px inside a 1031px card with no sideways scroll, neither cell clips, and the row is
    // as tall as the action sentence already made it. jsdom measures none of that, so this
    // pins the mechanism: no cap, no nowrap, and the whole name in the cell and on hover.
    respondWith([row({ shop: { id: "s1", name: "The Very Long Named Cairo Bazaar And Lamp Studio" } })]);
    render(<ReconciliationQueuePage />);

    const shop = await waitFor(() =>
      screen.getByText("The Very Long Named Cairo Bazaar And Lamp Studio"),
    );
    expect(shop.className).not.toContain("truncate");
    expect(shop.className).not.toContain("whitespace-nowrap");
    expect(String(shop.className).split(/\s+/)).toContain("min-w-[8rem]");
    expect(shop.getAttribute("title")).toBe("The Very Long Named Cairo Bazaar And Lamp Studio");
  });

  it("offers a close, not a completion, for a row whose money came back in full", async () => {
    respondWith([
      row({ id: "ord_01HZX9REFUND", refundStatus: "refunded", refundedMinor: 48700, refundSettledMinor: 48700 }),
      row({ id: "ord_01HZX9CLEAN1" }),
    ]);
    render(<ReconciliationQueuePage />);

    await waitFor(() => expect(screen.getByText("Close as refunded")).toBeTruthy());
    // The refunded row cannot be completed, so the only completion on screen is
    // the other row's, and the refunded one's action closes it as Cancelled.
    expect(screen.getAllByRole("button", { name: /Complete order/ })).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: /Close as refunded/ })).toHaveLength(1);
  });

  it("offers no close when only part of the money came back", async () => {
    respondWith([row({ id: "ord_01HZX9PARTIAL", refundStatus: "pending", refundedMinor: 10000, refundSettledMinor: 10000 })]);
    render(<ReconciliationQueuePage />);

    await waitFor(() => expect(screen.getByText("Refunded in part")).toBeTruthy());
    // Neither action: a completion would deliver an order the buyer was paid for,
    // and a close would say the whole order came back when it did not.
    expect(screen.queryByRole("button", { name: /Close as refunded/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Complete order/ })).toBeNull();
  });

  it("offers no close for a refund whose amount the row does not record", async () => {
    respondWith([row({ id: "ord_01HZX9NOREC", refundStatus: "refunded", refundedMinor: 0 })]);
    render(<ReconciliationQueuePage />);

    await waitFor(() => expect(screen.getByText("Refund on record")).toBeTruthy());
    expect(screen.queryByRole("button", { name: /Close as refunded/ })).toBeNull();
  });

  it("gives the buyer column the same treatment, with a shorter fallback", async () => {
    respondWith([
      row({ id: "ord_01HZX9NOBUYER", user: null }),
      row({ id: "ord_01HZX9BUYER2", user: { id: "u2", name: "Youssef Hany El-Sayed Ibrahim" } }),
    ]);
    render(<ReconciliationQueuePage />);

    const fallback = await waitFor(() => screen.getByText("No buyer"));
    // Same change as the shop's: a floor instead of a cap, and the whole name visible.
    expect(String(fallback.className).split(/\s+/)).toContain("min-w-[8rem]");
    expect(fallback.className).not.toContain("truncate");
    expect(screen.queryByText("No buyer recorded")).toBeNull();
    const buyer = screen.getByText("Youssef Hany El-Sayed Ibrahim");
    expect(buyer.className).not.toContain("truncate");
    expect(buyer.getAttribute("title")).toBe("Youssef Hany El-Sayed Ibrahim");
  });

  it("copies the full id from the row and says so", async () => {
    const writeText = jest.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    respondWith([row()]);
    render(<ReconciliationQueuePage />);

    const copy = await waitFor(() =>
      screen.getByRole("button", { name: `Copy the full order id (${row().id})` }),
    );
    fireEvent.click(copy);

    await waitFor(() => expect(writeText).toHaveBeenCalledWith(row().id));
    await waitFor(() => expect(screen.getByText("Copied")).toBeTruthy());
  });

  // Row 977 / #998: a lost chargeback left a Paid order stamped for good, and the
  // only control the row drew was the dead "Refund on record" span, because
  // "disputed" is one of the states a close is refused in. The money is the
  // bank's, so the row offers the third outcome instead.
  const chargebackRow = () =>
    row({
      status: "Paid",
      refundStatus: "disputed",
      reconciliationReason: DISPUTE_RECONCILIATION_REASON,
    });

  it("offers the chargeback close on a row whose payment lost a chargeback", async () => {
    respondWith([chargebackRow()]);
    render(<ReconciliationQueuePage />);

    await waitFor(() => expect(screen.getByText("Record chargeback loss")).toBeTruthy());
    // Not the dead end it used to be, and not a completion the clear route refuses.
    expect(screen.queryByText("Refund on record")).toBeNull();
    expect(screen.queryByText("Complete order")).toBeNull();
  });

  it("offers the beside-refund close on a row whose refund went back and whose loss is not recorded", async () => {
    // The shape: a refund that really moved, a dispute named on the order, and no figure for it. The
    // route can record the bank's loss without touching the refund, and the row has to say so in words
    // that match what the press does - a person pressing "Record chargeback loss" here would expect the
    // refund to go with it.
    respondWith([
      row({
        status: "Paid",
        refundStatus: "refunded",
        refundedMinor: 48700,
        refundSettledMinor: 48700,
        chargebackDisputeId: "dp_stub_beside",
        reconciliationReason: DISPUTE_RECONCILIATION_REASON,
      }),
    ]);
    render(<ReconciliationQueuePage />);

    await waitFor(() =>
      expect(screen.getByText("Record what the bank took, beside the refund")).toBeTruthy(),
    );
    expect(screen.queryByText("Record chargeback loss")).toBeNull();
    expect(screen.queryByText("Refund on record")).toBeNull();
  });

  // Row 1077: the amount and the reason are collected in one confirmation that prints the
  // order and the shop, instead of the two prompts these cases used to drive. The two
  // assertions are the ones they always made - the figure goes on the wire in minor units,
  // and a figure above the order sends nothing - read off the panel that replaced them.
  it("sends what the bank took, in minor units, to the chargeback route", async () => {
    respondWith([chargebackRow()]);
    http.post.mockResolvedValue({ data: { success: true, message: "The chargeback loss is recorded." } });
    render(<ReconciliationQueuePage />);

    fireEvent.click(await waitFor(() => screen.getByText("Record chargeback loss")));
    fireEvent.change(screen.getByLabelText("Amount the bank took (EGP)"), { target: { value: "487" } });
    fireEvent.change(screen.getByLabelText(/Why is this order being closed/), {
      target: { value: "Stripe shows the dispute closed as lost" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Record the loss" }));

    await waitFor(() => expect(http.post).toHaveBeenCalledTimes(1));
    expect(http.post.mock.calls[0][0]).toBe(
      "/order/api/admin-close-lost-chargeback/ord_01HZX9ABCDEFGH"
    );
    // EGP in the panel, minor units on the wire: the route records piastres, and
    // 487 EGP is 48700 of them.
    expect(http.post.mock.calls[0][1]).toEqual({
      amountMinor: 48700,
      reason: "Stripe shows the dispute closed as lost",
    });
  });

  it("sends nothing when the amount is more than the order charged", async () => {
    respondWith([chargebackRow()]);
    render(<ReconciliationQueuePage />);

    fireEvent.click(await waitFor(() => screen.getByText("Record chargeback loss")));
    fireEvent.change(screen.getByLabelText("Amount the bank took (EGP)"), { target: { value: "500" } });
    fireEvent.change(screen.getByLabelText(/Why is this order being closed/), {
      target: { value: "Stripe shows the dispute closed as lost" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Record the loss" }));

    // By element, not by text: the slot under the field now warns in the submit's own sentence
    // before the click, so the words are on screen twice by design and a text query counts them
    // instead of reading them. The refusal is the alert; the assertion is that the operator is
    // told and that nothing was written.
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toMatch(/more than the order charged/),
    );
    expect(http.post).not.toHaveBeenCalled();
  });

  it("draws an empty queue as a sentence, without a table or a pager", async () => {
    respondWith([]);
    render(<ReconciliationQueuePage />);

    await waitFor(() =>
      expect(
        screen.getByText("Nothing is waiting for a decision."),
      ).toBeTruthy(),
    );
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.queryByText(/Page 1 of/)).toBeNull();
    expect(screen.queryByText("Order")).toBeNull();
  });
});

// A lost-claim order carries a 205-character sentence. It is the reason the row's
// action exists, so it belongs with the action and not in the Order column, which
// has to stay scannable: at 1280 that cell is about 106px wide and the 139-character
// dispute sentence already ran to thirteen lines there.
describe("a lost-claim order", () => {
  // The count is on the wire, and the operator reads a screen. A route that answers `skipped` and a
  // page that never prints it is the defect this case exists for: the API stays correct and the
  // screen goes silent, which is what the route's own comment is written against.
  it("prints how many rows on the page were skipped, with the ids, beside the list", async () => {
    http.get.mockResolvedValue({
      data: {
        success: true,
        orders: [row()],
        total: 3,
        totalPages: 1,
        skipped: 2,
        skippedOrderIds: ["ord_01HZX9AAAAAAA1", "ord_01HZX9AAAAAAA2"],
      },
    });

    render(<ReconciliationQueuePage />);

    await waitFor(() =>
      expect(screen.getByText(/2 orders on this page were skipped/)).toBeTruthy(),
    );
    expect(screen.getByText(/stay out of the list until that is repaired/)).toBeTruthy();
    // The ids, because the count alone is a number with nothing behind it - and one element each, so
    // each is one token that copies whole rather than a paragraph `break-all` split mid-id.
    // The region is the sentence; the ids are the list under it, outside the announcement, so a
    // screen reader hears the count rather than the count and every handle.
    const notice = screen.getByRole("status");
    expect(notice.textContent).toMatch(/2 orders on this page were skipped/);
    expect(notice.textContent).toMatch(/Nothing has been decided or cleared/);
    // And the box is drawn here, so the empty-className case above is not asserting a page that
    // never renders one.
    expect((notice.parentElement as HTMLElement).className).toContain("bg-amber-50");
    expect(within(notice).queryAllByRole("listitem")).toHaveLength(0);
    expect(screen.getAllByRole("listitem").map((item: HTMLElement) => item.textContent)).toEqual([
      "ord_01HZX9AAAAAAA1",
      "ord_01HZX9AAAAAAA2",
    ]);
    expect(document.body.textContent).not.toMatch(/ord_01HZX9AAAAAAA1, ord_01HZX9AAAAAAA2/);
    // Each id one token: `break-words`, not `break-all`, so a 172.8px id is not split in a 244px
    // paragraph at 390.
    expect(
      screen.getAllByRole("listitem").every((item: HTMLElement) => item.className.includes("break-words")),
    ).toBe(true);
    // And the queue is not reported as empty: a row rendered.
    expect(screen.queryByText(/Nothing is waiting for a decision/)).toBeNull();
  });

  it("has the live region in the tree while the read is still out, empty", async () => {
    // The region must exist before the sentence does. It used to sit behind `!loading && !error`,
    // so the container, the region and the text all mounted in one commit when the read landed -
    // which is the pattern the region exists to avoid. Nothing else in this file renders the page
    // in its loading state, so a gate could move back over the region with the suite green.
    http.get.mockReturnValue(new Promise(() => {}));

    render(<ReconciliationQueuePage />);

    const region = screen.getByRole("status");
    expect(region.textContent).toBe("");
    expect((region.parentElement as HTMLElement).className).toBe("");
  });

  it("does not paint the amber box on a page change out of a skipped page", async () => {
    // `skipped` is written when a read resolves, so it still holds the old count while the next
    // page's read is out. Styling the box on that alone paints an amber stripe with no text for the
    // length of the read - a state this cut would have introduced, since before it the whole box
    // sat behind the loading gate.
    http.get.mockResolvedValueOnce({
      data: {
        success: true,
        orders: [row()],
        total: 40,
        totalPages: 2,
        skipped: 2,
        skippedOrderIds: ["ord_01HZX9AAAAAAA1", "ord_01HZX9AAAAAAA2"],
      },
    });
    http.get.mockReturnValue(new Promise(() => {}));

    render(<ReconciliationQueuePage />);

    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toMatch(/2 orders on this page were skipped/),
    );
    const box = () => screen.getByRole("status").parentElement as HTMLElement;
    expect(box().className).toContain("bg-amber-50");

    fireEvent.click(screen.getByRole("button", { name: /Next/ }));

    await waitFor(() => expect(box().className).toBe(""));
    expect(screen.getByRole("status").textContent).toBe("");
    expect(screen.queryAllByRole("listitem")).toHaveLength(0);
  });

  it("does not promise a list it has no ids for", async () => {
    // `skipped` and `skippedOrderIds` are separate response fields and the page guards the second
    // with Array.isArray, so a count with no ids array is a reachable state: the sentence must not
    // send a listener to a list that is not there.
    http.get.mockResolvedValue({
      data: { success: true, orders: [row()], total: 3, totalPages: 1, skipped: 3 },
    });

    render(<ReconciliationQueuePage />);

    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toMatch(/3 orders on this page were skipped/),
    );
    expect(screen.getByRole("status").textContent).not.toMatch(/The order ids are listed below/);
    expect(screen.queryAllByRole("listitem")).toHaveLength(0);
  });

  it("says nothing at all when nothing on the page was skipped", async () => {
    // The banner renders on `skipped > 0`, and that condition is the whole guard: drop it and the
    // notice announces "0 orders on this page were skipped" on every healthy page. Every other case
    // in this file seeds a skip, so nothing else here reds for that - this one exists to hold it.
    http.get.mockResolvedValue({
      data: { success: true, orders: [], total: 0, totalPages: 0, skipped: 0, skippedOrderIds: [] },
    });

    render(<ReconciliationQueuePage />);

    await waitFor(() => expect(screen.getByText("Nothing is waiting for a decision.")).toBeTruthy());
    // The region is in the tree from the first paint and empty when nothing is skipped: nothing is
    // announced on a healthy page, and this is the case that catches the guard being deleted - with
    // `skipped > 0` gone the region reads "0 orders on this page were skipped".
    expect(screen.getByRole("status").textContent).toBe("");
    // The box itself draws nothing: the whole class string, the margins included, is conditional on
    // a skip. This is the rendered className rather than a regex over source, so a class that moves
    // in the JSX or a style that becomes unconditional reds it. Pixels are still the frame's job.
    expect((screen.getByRole("status").parentElement as HTMLElement).className).toBe("");
    expect(screen.queryByText(/were skipped/)).toBeNull();
    expect(screen.queryByText(/was skipped/)).toBeNull();
    expect(screen.queryAllByRole("listitem")).toHaveLength(0);
  });

  // A page whose every row was skipped answers orders: [] with the count at the limit. Read as
  // "Nothing is waiting for a decision" it is a false all-clear: the orders are stamped and waiting.
  it("says nothing on the page could be shown, rather than that nothing is waiting", async () => {
    http.get.mockResolvedValue({
      data: {
        success: true,
        orders: [],
        total: 20,
        totalPages: 1,
        skipped: 20,
        skippedOrderIds: Array.from({ length: 20 }, (_, i) => `ord_01HZX9BBBBBB${String(i + 1).padStart(2, "0")}`),
      },
    });

    render(<ReconciliationQueuePage />);

    await waitFor(() =>
      expect(screen.getByText(/20 orders on this page were skipped/)).toBeTruthy(),
    );
    // One notice, not two. The card below the banner says the same thing in different words, and
    // before the ceiling changed it was the only notice - so the duplicate is new, and this is the
    // case that keeps it from coming back.
    expect(screen.queryByText("Nothing on this page could be shown.")).toBeNull();
    expect(screen.queryByText(/are stamped and waiting/)).toBeNull();
    expect(screen.queryByText("Nothing is waiting for a decision.")).toBeNull();

    // The count reaches the page size here, and the banner used to need a renderable row to print -
    // so twenty skipped, the one count PAGE_SIZE allows, arrived under this sentence with the ids in
    // a second paragraph and no announcement. It renders at its own limit now, once.
    const notice = screen.getByRole("status");
    expect(notice.textContent).toMatch(/20 orders on this page were skipped/);
    expect(notice.textContent).toMatch(/Nothing has been decided or cleared/);
    // Twenty handles, one element each: the count the page size allows is asserted here rather than
    // left to the frame, so the list cannot be capped or joined without a case going red.
    // The exact set, not a count: a count of twenty passes when one id is duplicated and one is
    // dropped, and the ids are the handle someone repairs the rows from.
    const ids = screen.getAllByRole("listitem").map((item: HTMLElement) => item.textContent);
    expect(ids).toEqual(Array.from({ length: 20 }, (_, i) => `ord_01HZX9BBBBBB${String(i + 1).padStart(2, "0")}`));
    expect(screen.getByRole("list", { name: "Skipped order ids" })).toBeTruthy();
    // The announcement names what it is not reading, so a listener is not sent looking for rows.
    expect(notice.textContent).toMatch(/The order ids are listed below/);
  });

  it("keeps the singular sentence grammatical: one row stays stamped and stays out", async () => {
    // The rendered sentence read "It stays stamped and stay out of the list" - the plural verb left
    // behind by the shared tail. It is the sentence an operator reads at the one count they see most.
    http.get.mockResolvedValue({
      data: {
        success: true,
        orders: [row()],
        total: 2,
        totalPages: 1,
        skipped: 1,
        skippedOrderIds: ["ord_01HZX9CCCCCC01"],
      },
    });

    render(<ReconciliationQueuePage />);

    await waitFor(() => expect(screen.getByText(/1 order on this page was skipped/)).toBeTruthy());
    const notice = screen.getByRole("status");
    expect(notice.textContent).toMatch(/It stays stamped and stays out of the list/);
    expect(notice.textContent).not.toMatch(/It stays stamped and stay out of the list/);
  });

  it("says the state and the reason in one paragraph, and the button names it instead of repeating it", async () => {
    respondWith([row({ reconciliationReason: LOST_CLAIM_RECONCILIATION_REASON })]);
    render(<ReconciliationQueuePage />);

    // The state, in a line.
    await waitFor(() => expect(screen.getByText("Completion did not go through")).toBeTruthy());

    // One paragraph of visible text a person can read, not a title only a mouse can
    // find: a touch screen and a keyboard cannot hover, which is what row 1059 was about.
    const paragraph = document.getElementById("lost-claim-why-ord_01HZX9ABCDEFGH");
    expect(paragraph).toBeTruthy();
    const text = paragraph?.textContent ?? "";
    // Every fact survives, and each is checked as its own sentence.
    expect(text).toContain("Payment captured");
    expect(text).toContain("Nothing was completed and nothing refunded");
    expect(text).toContain("A person decides: complete or refund");
    expect(text).toContain(
      "Completing asks the provider first and can close the order as Cancelled instead",
    );
    expect(text).toContain("The provider may have already paid the buyer back");
    // The opening clause the label already carries is not said a second time.
    const said = (document.body.textContent ?? "").match(/completion did not go through/gi) ?? [];
    expect(said).toHaveLength(1);

    // The button names that paragraph, and does not print a second block of its own.
    const button = screen.getByRole("button", { name: "Complete order" });
    expect(button.getAttribute("aria-describedby")).toBe("lost-claim-why-ord_01HZX9ABCDEFGH");
    expect(screen.queryByText(/This asks the payment provider first/)).toBeNull();
    expect(document.getElementById("action-why-ord_01HZX9ABCDEFGH")).toBeNull();

    // The Order column is the cell carrying the order's id, and it holds the id and the
    // date and nothing else.
    const orderLink = document.querySelector('a[href="/order/ord_01HZX9ABCDEFGH"]');
    expect(orderLink).toBeTruthy();
    const orderCell = orderLink?.closest("td") ?? null;
    expect(orderCell).toBeTruthy();
    expect(orderCell?.textContent ?? "").not.toContain("Payment captured");
  });

  it("leaves every other row's action explanation where it was", async () => {
    respondWith([row()]);
    render(<ReconciliationQueuePage />);

    await waitFor(() => expect(screen.getByRole("button", { name: "Complete order" })).toBeTruthy());
    // Not a lost-claim row, so the button still carries its own paragraph and names it.
    const explanation = document.getElementById("action-why-ord_01HZX9ABCDEFGH");
    expect(explanation).toBeTruthy();
    expect(explanation?.textContent ?? "").toContain("This asks the payment provider first");
    expect(
      screen.getByRole("button", { name: "Complete order" }).getAttribute("aria-describedby"),
    ).toBe("action-why-ord_01HZX9ABCDEFGH");
    expect(document.getElementById("lost-claim-why-ord_01HZX9ABCDEFGH")).toBeNull();
  });
});

// Row 1097, measured on the rendered page rather than read off the classes: at 1280
// with long buyer and shop names beside it, the Total cell had room for "12,345.67"
// and put "EGP" on the next line. The figure is one amount, so it must not break, and
// the columns that already truncate give up the few pixels instead. jsdom has no
// layout, so what is asserted here is the rule that stops the break; the two rendered
// frames are what show the cell one line tall.
it("keeps a total on one line instead of breaking the figure from its currency", async () => {
  http.get.mockResolvedValue({
    data: { orders: [row({ id: "ord_01HZX9ABCDEFG1", total: 12345.67 })], total: 1, totalPages: 1 },
  });

  render(<ReconciliationQueuePage />);

  const figure = await screen.findByText("12,345.67 EGP");
  expect(String(figure.className).split(/\s+/)).toContain("whitespace-nowrap");
  const header = screen.getByRole("columnheader", { name: "Total" });
  expect(String(header.className).split(/\s+/)).toContain("whitespace-nowrap");
});

describe("a row whose decision is owed on the expiry queue (row 1193)", () => {
  // The clear route refuses these two kinds now, so a complete control here would be a button
  // that always refuses. The row stays, says what it is waiting for, and points at the screen
  // where the decision is recorded.
  const expiryRows = () => [
    row({
      id: "ord_expiry_live",
      reconciliationKind: "payment_unconfirmed_at_expiry",
      reconciliationReason: PAYMENT_UNCONFIRMED_AT_EXPIRY_REASON,
    }),
    row({
      id: "ord_expiry_unreadable",
      reconciliationKind: "provider_unreachable_at_expiry",
      reconciliationReason: PROVIDER_UNREACHABLE_AT_EXPIRY_REASON,
    }),
    row({
      id: "ord_completion_refused",
      reconciliationKind: "completion_refused",
      reconciliationReason: COMPLETION_REFUSED_RECONCILIATION_REASON,
    }),
  ];

  for (const width of [1280, 1024]) {
    it(`offers no complete control for either kind at ${width}px, and still offers it for completion_refused`, async () => {
      // jsdom has no layout, so the width is a container the tree renders inside rather than a
      // measurement: what this pins is that the same three rows render the same way at both
      // widths, and that the control's presence does not depend on the width. The real-browser
      // render at these two widths is the UI reviewer's.
      respondWith(expiryRows());
      render(
        <div style={{ width }}>
          <ReconciliationQueuePage />
        </div>,
      );

      await screen.findAllByText("Decision owed");

      // Two rows say the decision is owed, one row still offers the action.
      expect(screen.getAllByText("Decision owed")).toHaveLength(2);
      expect(screen.getAllByText("Complete order")).toHaveLength(1);
      // And the way to the queue is a link, once per row, so a person is not left with a true
      // refusal and nowhere to go. It is a link rather than the path in prose because the path
      // measured 170px in a 166px note and always broke mid-word.
      const queueLinks = screen.getAllByRole("link", { name: "Open the expiry queue" });
      expect(queueLinks).toHaveLength(2);
      for (const link of queueLinks) {
        expect(link.getAttribute("href")).toBe("/dashboard/reconciliation-work");
        // `hrefIsServed` resolves the href's first segment against the app directory's top-level
        // folders, so this catches a section this app no longer serves. It does not catch a
        // mistyped or renamed child path under a live section - both assertions here stay green.
        expect(hrefIsServed(ADMIN_APP, link.getAttribute("href"))).toBe(true);
      }
      // The rows themselves are not hidden: both reasons are on the screen.
      expect(screen.getByText(/still reported this payment as open/)).toBeTruthy();
      expect(screen.getByText(/could not be asked what this payment did/)).toBeTruthy();
    });
  }
});

  it("says an expiry row's reason once, in the action cell, not again in the order column", async () => {
    // The reviewer measured the row at 273px: the stored sentence ran thirteen lines in the 144px
    // order column at 1280 (106px at 1024) beside a 166px action cell saying the same thing in
    // other words. Both copies are the row's own sentence, so the column copy is the one that
    // goes. A row whose sentence is not one of ours still prints it, because that sentence is the
    // only thing it has to say, so this also pins that the suppression did not become "print no
    // reasons at all".
    respondWith([
      row({
        id: "ord_expiry_live",
        reconciliationKind: "payment_unconfirmed_at_expiry",
        reconciliationReason: PAYMENT_UNCONFIRMED_AT_EXPIRY_REASON,
      }),
      row({
        id: "ord_expiry_unreadable",
        reconciliationKind: "provider_unreachable_at_expiry",
        reconciliationReason: PROVIDER_UNREACHABLE_AT_EXPIRY_REASON,
      }),
      row({ id: "ord_someone_elses", reconciliationReason: "Buyer asked us to hold the units." }),
    ]);
    render(<ReconciliationQueuePage />);

    await screen.findAllByText("Decision owed");
    expect(screen.queryByText(PAYMENT_UNCONFIRMED_AT_EXPIRY_REASON)).toBeNull();
    expect(screen.queryByText(PROVIDER_UNREACHABLE_AT_EXPIRY_REASON)).toBeNull();
    expect(screen.getByText("Buyer asked us to hold the units.")).toBeTruthy();
    // The row still says what it is waiting for, once, where the person looks for the button.
    const live = document.getElementById("expiry-decision-owed-ord_expiry_live");
    expect(live?.textContent).toContain("still reported this payment as open");
    expect(live?.textContent).toContain("Open the expiry queue");
  });

describe("the sentence that stands where the button was", () => {
  // The money reviewer's finding: decideReconciliationWorkItem writes the work item and an audit
  // row and nothing else. Nothing reads a decided row to clear an order, and the work queue lists
  // undecided rows only, so the person who followed the old wording came back to this same row
  // with the same stamp on it, told to do a thing they had just done. This pins the correction
  // rather than the topic: a case that only checked the sentence exists, or that it names the
  // queue, passes on the false version too.
  const sentences = [
    decisionOwedSentence({
      reconciliationKind: "payment_unconfirmed_at_expiry",
      reconciliationReason: PAYMENT_UNCONFIRMED_AT_EXPIRY_REASON,
    }),
    decisionOwedSentence({
      reconciliationKind: "provider_unreachable_at_expiry",
      reconciliationReason: PROVIDER_UNREACHABLE_AT_EXPIRY_REASON,
    }),
  ];

  it("does not promise that recording a decision clears the stamp", () => {
    expect(sentences).toHaveLength(2);
    for (const sentence of sentences) {
      // Where the decision is recorded, or the person has nowhere to go. The path itself is a
      // link beside the sentence rather than prose inside it.
      expect(sentence).toContain("expiry queue");
      expect(sentence).not.toContain("/dashboard/");
      // And that recording it is not the end of the job.
      expect(sentence).toContain("does not move this order");
      // And no exit is named, because none exists yet: the clear route refuses these rows and no
      // page moves them. Naming one would be the same lie in a new place.
      expect(sentence).not.toMatch(/moved on through its own page/);
      expect(sentence).not.toMatch(/clear this stamp/);
      // The promise the old wording made, which was not true.
      expect(sentence).not.toMatch(/stamp leaves with it/);
    }
  });
});

it("offers no close on a row whose record says an amount is owed back", async () => {
  // Row five. The queue classified a row from the committed figure and the decided statuses only,
  // so an order whose record says 300.00 is owed back - with no committed figure and no status -
  // read as untouched, and the screen offered the close on a refund the order already states. The
  // server's own predicate counts the owed amount as a refund on the record
  // (refund-on-record.ts:26-38, hasRefundOnRecord), which is the rule this screen has to share.
  respondWith([row({ refundOwedMinor: 30000, refundStatus: null })]);
  render(<ReconciliationQueuePage />);
  await screen.findByText(/Nour Hassan/);

  expect(screen.queryByText("Close as refunded")).toBeNull();
  expect(screen.queryByText("Complete order")).toBeNull();
  expect(screen.getByText("Refund on record")).toBeTruthy();
});

it("prints the server's sentence even when the row's own reason is above it, because the figures are the point", async () => {
  // The row's own stamped reason is the more precise sentence of the two and it is printed beside
  // the control, so the sub-line must not say the same absence again. Measured on the frame: the
  // reason "A refund settled on this order and the record carries no total to compare it against."
  // sat four lines above "This row carries no order total to compare it against", on one row, in one
  // cell. Same shape as the decided-status arm, where the absence is stated twice as well.
  //
  // The sub-line keeps the two things only it can say: the figures the row carries, and the
  // consequence for the close.
  const reason = "A refund settled on this order and the record carries no total to compare it against.";
  respondWith([row({ total: 0, refundSettledMinor: 10000, reconciliationReason: reason })]);
  render(<ReconciliationQueuePage />);
  await screen.findByText(/Nour Hassan/);

  // The reason above says the total is absent; the sentence below says what that costs, with the
  // figure the row carries. Two statements, not one repeated - and the figure is what a person
  // acting on the row needs, so the duplication is the smaller harm (row 2233's ruling).
  const details = screen.getAllByTestId("action-detail");
  const subline = details[details.length - 1].textContent ?? "";
  expect(subline).toMatch(/100\.00/);
  expect(subline).toMatch(/asks the payment provider/);
});

it("names the settled figure on a row that has one and no total, instead of denying it", async () => {
  // The second shape rowMoney sends to this cell: a settled figure with no order total to compare it
  // against (page.tsx:216-221). That row carries money by definition - settled > 0 is what puts it
  // here - so a sentence saying "the settled figure is not recorded here" denies the figure it was
  // classified by. Rendered with total 0, refundSettledMinor 10000 and refundOwedMinor 30000, the
  // cell read exactly that. The old sentence was wrong here too, which is why this is a shape the
  // cut claimed to cover and did not rather than a regression it introduced.
  //
  // The loosening case for this clause: it reds when the sentence names an absent figure the row
  // actually carries.
  respondWith([row({ total: 0, refundSettledMinor: 10000, refundOwedMinor: 30000 })]);
  render(<ReconciliationQueuePage />);
  await screen.findByText(/Nour Hassan/);

  const sentence = screen.getByTestId("action-detail").textContent ?? "";
  // The debt arm answers first now (row 2233's ruling: the clear gains the debt arm), so the cell
  // names the figure the order owes rather than the one that settled, and says the total it would
  // compare against is absent. It never denies a figure the row carries.
  expect(sentence).toMatch(/300\.00/);
  expect(sentence).toMatch(/no total to compare/);
  expect(sentence).not.toMatch(/amount is not recorded/);
  expect(sentence).not.toMatch(/of the 0\.00 EGP refunded/);
});

it("keeps the decided-status row on the sentence it has, and never states a zero as owed", async () => {
  // The arm boundary, pinned because nothing held it: widening the owed arm to `owed >= 0` reds
  // nothing on the cases above and is not harmless. rowMoney reaches this cell from a decided refund
  // status with no figures at all (page.tsx:227), and the widened arm swallows that row, so the
  // cell reads "This order records 0.00 EGP as owed back to the buyer" - the same class of false
  // sentence the owed arm exists to remove, one arm over.
  //
  // A guard needs the case that fails when it is loosened, not only the one that passes when the
  // feature works. Removing the owed arm entirely reds exactly one case above; loosening it reds
  // this one.
  respondWith([row({ refundStatus: "refunded" })]);
  render(<ReconciliationQueuePage />);
  await screen.findByText(/Nour Hassan/);

  const sentence = screen.getByTestId("action-detail").textContent ?? "";
  // The server's sentence for this shape, which says the same fact in better words: marked
  // refunded with no amount, and nothing still moving. The case pinned the page's old wording and
  // is what told us the words changed (row 2233).
  expect(sentence).toMatch(/no amount is recorded on it/);
  expect(sentence).toMatch(/Nothing is still moving/);
  expect(sentence).not.toMatch(/records 0\.00 EGP as owed back/);
});

it("names the figure the record has on an owed row, instead of saying the amount is not recorded", async () => {
  // The sentence half of the case above, which pins only that the close is withheld. On the row the
  // verifier drove, the order records refundOwedMinor 30000 and the row's Total column prints
  // 300.00 EGP, and the cell beside it said "the amount is not recorded here" - true of the
  // committed figure, which is absent, and false of the owed one, which the row carries. A reader
  // who sees a figure and a sentence denying one reads the screen as broken.
  //
  // The refusal itself is not in question: the clear route closes only when the provider confirms
  // the whole order came back (reconciliation.ts, `refund.kind === "refunded_in_full"`), so the
  // clause about the whole order is the route's own condition and stays.
  respondWith([row({ refundOwedMinor: 30000, refundStatus: null })]);
  render(<ReconciliationQueuePage />);
  await screen.findByText(/Nour Hassan/);

  const sentence = screen.getByTestId("action-detail").textContent ?? "";
  expect(sentence).toMatch(/300\.00/);
  expect(sentence).not.toMatch(/amount is not recorded here/);
});

it("takes the owed arm on a row that is both owed back and unread", async () => {
  // The one shape where the ordering is load-bearing: an amount owed back with neither money column
  // on the payload. #2092's arm answers the absence of every figure with "unknown"; this row does
  // carry a figure - the amount owed - so it is owed first and the absence arm never sees it.
  // Without the ordering the row would read as unread and the close would still be withheld, but by
  // the wrong arm: "unknown" says the figures did not arrive, when the record says money is owed.
  respondWith([
    row({ refundOwedMinor: 30000, refundStatus: null, refundedMinor: undefined, refundSettledMinor: undefined }),
  ]);
  render(<ReconciliationQueuePage />);
  await screen.findByText(/Nour Hassan/);

  expect(screen.queryByText("Close as refunded")).toBeNull();
  expect(screen.queryByText("Complete order")).toBeNull();
  expect(screen.getByText("Refund on record")).toBeTruthy();
  expect(screen.queryByText(/figures did not arrive|could not be read/i)).toBeNull();
});

// The write paths. Every API response carries a message, so the caller's fallback only runs when
// there is NO response at all - a network failure, a timeout, a body from something that is not the
// API. That is exactly where the client has no evidence, and where the write may have committed
// with the reply lost. "Nothing was changed" was the one claim it could not support.
const FULL_ROW = { id: "ord_01HZX9CONFIRM", refundStatus: "refunded", refundedMinor: 48700, refundSettledMinor: 48700 };

it("says it could not confirm the close was recorded when the reply never came back", async () => {
  respondWith([row(FULL_ROW)]);
  jest.spyOn(window, "prompt").mockReturnValue("refund settled with the provider");
  http.post.mockRejectedValue(Object.assign(new Error("Network Error"), { response: undefined }));
  render(<ReconciliationQueuePage />);

  await waitFor(() => expect(screen.getByText("Close as refunded")).toBeTruthy());
  fireEvent.click(screen.getByText("Close as refunded"));

  await waitFor(() => expect(screen.getByText(/We could not confirm this was recorded/)).toBeTruthy());
  expect(screen.queryByText(/Nothing was changed/)).toBeNull();
});

it("shows the route's own words on a 409 rather than the unknown fallback", async () => {
  respondWith([row(FULL_ROW)]);
  jest.spyOn(window, "prompt").mockReturnValue("refund settled with the provider");
  http.post.mockRejectedValue(
    Object.assign(new Error("409"), {
      response: { status: 409, data: { message: "The units are still gone, so the order was not completed." } },
    }),
  );
  render(<ReconciliationQueuePage />);

  await waitFor(() => expect(screen.getByText("Close as refunded")).toBeTruthy());
  fireEvent.click(screen.getByText("Close as refunded"));

  await waitFor(() =>
    expect(screen.getByText(/The units are still gone, so the order was not completed\./)).toBeTruthy(),
  );
  expect(screen.queryByText(/We could not confirm this was recorded/)).toBeNull();
});

// The structure, not the sentence. Site 1's try used to wrap the refresh as well as the write, so a
// load that failed after a successful close landed in the write's catch and denied a change that
// had happened. A case that only drives a rejected write passes either way, because both shapes
// reach the same catch - so this one drives a write that RETURNS and a refresh that then fails.
it("keeps the write's notice when the refresh after it fails", async () => {
  respondWith([row(FULL_ROW)]);
  jest.spyOn(window, "prompt").mockReturnValue("refund settled with the provider");
  http.post.mockResolvedValue({ data: { success: true, message: "The order was closed as refunded and the reconciliation stamp cleared." } });
  render(<ReconciliationQueuePage />);

  await waitFor(() => expect(screen.getByText("Close as refunded")).toBeTruthy());
  http.get.mockRejectedValue(new Error("Network Error"));
  fireEvent.click(screen.getByText("Close as refunded"));

  await waitFor(() =>
    expect(screen.getByText(/The order was closed as refunded and the reconciliation stamp cleared\./)).toBeTruthy(),
  );
  expect(screen.queryByText(/We could not confirm this was recorded/)).toBeNull();
  expect(screen.queryByText(/Nothing was changed/)).toBeNull();
});

// Site 2 is separate code with its own try and its own refresh, so site 1's cases say nothing about
// it. A case per site, not a case for the shared constant.
const LOST_CHARGEBACK_ROW = () =>
  row({ status: "Paid", refundStatus: "disputed", reconciliationReason: DISPUTE_RECONCILIATION_REASON });

it("says it could not confirm the chargeback loss was recorded when the reply never came back", async () => {
  respondWith([LOST_CHARGEBACK_ROW()]);
  http.post.mockRejectedValue(Object.assign(new Error("Network Error"), { response: undefined }));
  render(<ReconciliationQueuePage />);

  fireEvent.click(await waitFor(() => screen.getByText("Record chargeback loss")));
  fireEvent.change(screen.getByLabelText("Amount the bank took (EGP)"), { target: { value: "487" } });
  fireEvent.change(screen.getByLabelText(/Why is this order being closed/), {
    target: { value: "Stripe shows the dispute closed as lost" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Record the loss" }));

  await waitFor(() => expect(screen.getByText(/We could not confirm this was recorded/)).toBeTruthy());
  expect(screen.queryByText(/Nothing was changed/)).toBeNull();
});

it("keeps the chargeback notice when the refresh after it fails", async () => {
  respondWith([LOST_CHARGEBACK_ROW()]);
  http.post.mockResolvedValue({ data: { success: true, message: "The chargeback loss is recorded." } });
  render(<ReconciliationQueuePage />);

  fireEvent.click(await waitFor(() => screen.getByText("Record chargeback loss")));
  fireEvent.change(screen.getByLabelText("Amount the bank took (EGP)"), { target: { value: "487" } });
  fireEvent.change(screen.getByLabelText(/Why is this order being closed/), {
    target: { value: "Stripe shows the dispute closed as lost" },
  });
  http.get.mockRejectedValue(new Error("Network Error"));
  fireEvent.click(screen.getByRole("button", { name: "Record the loss" }));

  await waitFor(() => expect(screen.getByText(/The chargeback loss is recorded\./)).toBeTruthy());
  expect(screen.queryByText(/We could not confirm this was recorded/)).toBeNull();
  expect(screen.queryByText(/Nothing was changed/)).toBeNull();
});

// The premise the split rests on, pinned because nothing else says it: `load` catches its own
// failure and returns, so it cannot reject. The split keeps the write and the refresh as separate
// states on that premise; a refactor that let `load` throw would re-open the false sentence with
// nothing red, unless this case is here.
it("survives a failed load without throwing, which is the premise the split rests on", async () => {
  http.get.mockRejectedValue(new Error("Network Error"));
  render(<ReconciliationQueuePage />);
  await waitFor(() =>
    expect(screen.getByText(/The reconciliation queue could not be read/)).toBeTruthy(),
  );
});
