/**
 * @jest-environment jsdom
 */
// The profile page, where two surfaces describe one order's money.
//
// The profile card's recent-orders row printed the delivery chip and the amount and never
// read refundStatus, so an order the table showed as "Refund issued" - paid, delivered and
// refunded - read on the same screen as delivered with nothing said about the money. Both
// surfaces now print the refund's word, and these cases pin that they print the same one.
//
// What the table prints changed under this comparison: it now renders the orderHeadline the
// server sends (the same reader the order's own page uses) rather than deriving its own word
// from the fold. So the served row here carries that headline, and the equality below is
// between the card's own reading and the headline's label - the comparison that catches the
// card being left behind on its own derivation.
import { render, screen, cleanup, fireEvent } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const ordersGet = jest.fn();
const instanceGet = jest.fn();

jest.mock("axios", () => ({
  __esModule: true,
  default: { get: (...a: any[]) => ordersGet(...a), post: jest.fn(), put: jest.fn() },
}));
jest.mock("apps/user-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: (...a: any[]) => instanceGet(...a), post: jest.fn(), put: jest.fn() },
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("apps/user-ui/src/hooks/useRequiredAuth", () => ({
  __esModule: true,
  default: () => ({
    user: { id: "user-1", name: "Zeyad", email: "z@example.com" },
    isLoading: false,
  }),
}));
jest.mock("apps/user-ui/src/store", () => ({
  useStore: Object.assign(() => ({}), {
    getState: () => ({ clearSessionData: jest.fn() }),
  }),
}));
// The other tabs' panels fetch their own data and are not what this file is about.
jest.mock("apps/user-ui/src/shared/components/profile/ProfilePictureUpload", () => ({
  __esModule: true,
  default: () => <div />,
}));
jest.mock("apps/user-ui/src/shared/components/profile/FollowingSection", () => ({
  __esModule: true,
  default: () => <div />,
}));
jest.mock("apps/user-ui/src/shared/components/shippingAddress", () => ({
  __esModule: true,
  default: () => <div />,
}));
jest.mock("apps/user-ui/src/shared/components/change-password", () => ({
  __esModule: true,
  default: () => <div />,
}));
jest.mock("apps/user-ui/src/shared/components/cards/quick-action.card", () => ({
  __esModule: true,
  default: () => <div />,
}));

import { CHARGEBACK_LOST_LINE } from "@packages/utils/refund-copy";
import { MISSING_FIGURE, UNREADABLE_FIGURE } from "@packages/utils/readable-amount";
import ProfilePage from "../../apps/user-ui/src/app/(routes)/profile/page";

afterEach(cleanup);

// Both surfaces read the same feed: the page through axios, the table through the
// app's axios instance.
const serve = (orders: any[]) => {
  ordersGet.mockImplementation(async () => ({ data: { orders } }));
  instanceGet.mockImplementation(async (url: string) =>
    String(url).includes("get-user-orders")
      ? { data: { orders } }
      : {
          data: {
            notifications: [],
            meta: { totalNotifications: 0, unreadCount: 0, totalPages: 0, currentPage: 1 },
          },
        },
  );
};

const renderPage = () =>
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ProfilePage />
    </QueryClientProvider>,
  );

const delivered = {
  id: "64b7f0f0f0f0f0f0f0f0f0f0",
  status: "Paid",
  deliveryStatus: "Delivered",
  paymentMethod: "Credit Card",
  total: 120,
  createdAt: new Date("2026-12-01T10:00:00Z").toISOString(),
};

// What the server sends for a row: the headline it folds from the order's log, in the same
// shape the detail serves. The list prints this; the card derives its own word. The two
// agreeing is the point of these cases, so the headline is built from the same copy module
// the card reads rather than hand-typed.
const headline = (label: string, sentence = "") => ({ label, sentence, buyerUpdate: false });
const openOrdersTable = () => fireEvent.click(screen.getByRole("button", { name: /My Orders/i }));

it("prints a total the card cannot price as the sentence, not as 309 digits", async () => {
  // The figure, not a missing one: `1e308` is a readable double that formats into 309 characters,
  // and the card used to hand `order.total.toFixed(2)` straight to the formatter.
  serve([{ ...delivered, total: 1e308, orderHeadline: headline("Refund issued") }]);

  renderPage();

  expect(await screen.findByText(UNREADABLE_FIGURE)).toBeTruthy();
  // Separators stripped first: the formatter groups its digits, so a bare \d{30,} never
  // matches a printed figure and would pass on the broken tree.
  expect((document.body.textContent || "").replace(/[,\s]/g, "")).not.toMatch(/\d{30,}/);
});

it("still prints a large total the card can price, because the guard is on the figure not its size", async () => {
  serve([{ ...delivered, total: 1_000_000, orderHeadline: headline("Refund issued") }]);

  renderPage();

  expect(await screen.findByText("1,000,000.00 EGP")).toBeTruthy();
  expect(screen.queryByText(UNREADABLE_FIGURE)).toBeNull();
});

it("still prints a genuine zero as a figure, because zero is not an absent total", async () => {
  // The boundary this cut moved. A row whose total is really 0 is a priced order that cost nothing,
  // and it must print 0.00 EGP; a reader that answers the dash here has replaced a wrong number with
  // a wrong absence, and every other case in this file would stay green.
  serve([{ ...delivered, total: 0, orderHeadline: headline("Refund issued") }]);

  renderPage();

  await screen.findByText("0.00 EGP");
  // The card's own money cell, not any 0.00 on the screen: the amount and the status chip share
  // one parent, so this reads the figure the row prints for its total.
  const moneyCell = screen.getByTestId("recent-order-status").parentElement!;
  expect(moneyCell.textContent).toContain("0.00 EGP");
  expect(moneyCell.textContent).not.toContain(MISSING_FIGURE);
});

it("tells the card and the table the same thing about a delivered order that was refunded", async () => {
  serve([{ ...delivered, refundStatus: "refunded", orderHeadline: headline("Refund issued") }]);

  renderPage();

  // The card: one word for the order, the headline's. It used to print the delivery chip
  // with the refund word under it, so the same order read "Delivered" here and "Refund
  // issued" in the table beside it.
  const cardWords = await screen.findByText("Refund issued");
  expect(cardWords).toBeTruthy();
  expect(screen.getByTestId("recent-order-status").textContent).toBe("Refund issued");
  // The delivery word is gone from the card rather than sitting beside the headline's: two
  // words for one order is the defect this comparison exists to catch.
  expect(screen.queryByText("Delivered")).toBeNull();

  openOrdersTable();

  // The table, on the same screen, prints the headline's label for the same order - and it
  // is the same string the card derived. The cell is found by its own hook rather than by its
  // text: a cell located by the text it is supposed to print cannot tell the headline's label
  // from a word the cell derived itself, which is how the old comparison would have stayed
  // green while the card was left behind.
  const cells = await screen.findAllByTestId("order-list-headline");
  expect(cells.length).toBeGreaterThan(0);
  cells.forEach((cell) => {
    expect(cell.textContent).toContain(cardWords.textContent);
    // And the row's own status word is not what the cell prints: the fixture's column says
    // "Paid", and a cell that fell back to it would say so here.
    expect(cell.textContent).not.toContain("Paid");
  });
});

it("prints the refund's word in the status position instead of Paid, and prints it once", async () => {
  // The list printed the column's status with the refund words underneath it, so a refunded
  // row read "Paid" over "Refund issued" - the same two answers the order page had, one line
  // apart. Both surfaces print the refund's word in the status position now.
  serve([{ ...delivered, refundStatus: "refunded", orderHeadline: headline("Refund issued") }]);

  renderPage();

  await screen.findByText("Refund issued");
  openOrdersTable();

  const words = await screen.findAllByText("Refund issued");
  expect(words.length).toBeGreaterThan(0);
  // No "Paid" anywhere on the row, in either layout.
  expect(screen.queryByText("Paid")).toBeNull();
  // And once per row, not as a word plus a duplicate line under it.
  words.forEach((element) => {
    expect(element.textContent).toBe("Refund issued");
    expect(element.parentElement?.textContent?.match(/Refund issued/g)?.length).toBe(1);
  });
});

it("says nothing about a refund on an order that has none", async () => {
  serve([{ ...delivered, orderHeadline: headline("Paid", "The shop has your payment.") }]);

  renderPage();

  await screen.findByText(/Order #/);
  expect(screen.queryByText(/refund/i)).toBeNull();

  openOrdersTable();
  await screen.findAllByText("Paid");
  expect(screen.queryByText(/refund/i)).toBeNull();
});

it("reads the case's refusal on the card, not the status the row still carries", async () => {
  // The decision does not clear refundStatus, so a card reading the status alone
  // would print "Refund issued" over a decision that refused one.
  serve([
    {
      ...delivered,
      refundStatus: "refunded",
      caseDecision: { outcome: "no_refund", decidedAt: "2026-12-02T10:00:00Z" },
    },
  ]);

  renderPage();

  expect(await screen.findByText("No refund")).toBeTruthy();
  expect(screen.queryByText("Refund issued")).toBeNull();
});

it("keeps a cash order's refund line off the card, the way the table does", async () => {
  // Nothing was paid online, so the guard in refundStatusOf is what stops this row
  // printing a refund the buyer never sent money for.
  serve([{ ...delivered, paymentMethod: "Cash on delivery", refundStatus: "manual" }]);

  renderPage();

  await screen.findByText(/Order #/);
  expect(screen.queryByText(/refund/i)).toBeNull();
});

it("prints the money word on a shipped row whose payment was taken back, with one line of the fact under it", async () => {
  // The row the live pass found: shipped, and the payment taken back through a chargeback. The
  // list printed "Shipped" with nothing under it, so the dispute disappeared from the one surface
  // that has no refund block on it, while the order's own page still explained it. The label is
  // the money word now, and the fact rides under it on one clamped line.
  serve([
    {
      ...delivered,
      deliveryStatus: "Shipped",
      refundStatus: "disputed",
      orderHeadline: {
        label: "Payment disputed",
        sentence: "It has left the shop.",
        buyerUpdate: false,
        refundDetail: { sentence: CHARGEBACK_LOST_LINE, buyerUpdate: true },
      },
    },
  ]);

  renderPage();
  await screen.findByText("Payment disputed");
  openOrdersTable();

  const cells = await screen.findAllByTestId("order-list-headline");
  expect(cells.length).toBeGreaterThan(0);
  cells.forEach((cell) => {
    // The step does not speak for the money: the row is shipped and says so nowhere here.
    expect(cell.textContent).toContain("Payment disputed");
    expect(cell.textContent).not.toContain("Shipped");
    // The chargeback travels with the label, on the second line.
    expect(cell.textContent).toContain(CHARGEBACK_LOST_LINE);
    // And the explanatory sentence stays off the table: printed under every label it made each
    // row a paragraph and cost the list half its density. The card and the order's page keep it.
    expect(cell.textContent).not.toContain("It has left the shop.");
  });
});

it("leads the recent-orders card with the headline's word, not the delivery step", async () => {
  // The frame that found this: ORD-1042 read "Ordered" on the card with "Payment disputed"
  // under it, while the table on the same screen printed "Payment disputed" as the label.
  // This case records that shape. It is not the pin for where the word comes from: on this
  // row the card's own derivation would also say "Payment disputed", so agreement here
  // cannot tell a read of the payload from a derivation that happens to match. The case
  // below is the pin.
  serve([
    {
      ...delivered,
      deliveryStatus: "Ordered",
      refundStatus: "disputed",
      orderHeadline: { label: "Payment disputed", sentence: "It has left the shop.", buyerUpdate: false },
    },
  ]);

  renderPage();

  const cardStatus = await screen.findByTestId("recent-order-status");
  expect(cardStatus.textContent).toBe("Payment disputed");
  // Not the delivery step, and not the refund word printed a second time underneath it.
  expect(screen.queryByText("Ordered")).toBeNull();
  expect(screen.getAllByText("Payment disputed")).toHaveLength(1);

  openOrdersTable();
  const cells = await screen.findAllByTestId("order-list-headline");
  cells.forEach((cell) => {
    expect(cell.textContent).toContain(cardStatus.textContent as string);
    expect(cell.textContent).not.toContain("Ordered");
  });
});

it("takes the card's word from the payload, not from the row's own columns", async () => {
  // The pin. The row is shipped, its refundStatus is null and no case decided anything, so
  // the card's own reading of these columns can only ever say "Shipped" - refundViewOf has
  // nothing to say about a row with no refund fact on it. "Refund by hand" is a label the
  // server does produce, for a row whose refund is owed and paid by hand (refundStatus
  // "manual"), and it is impossible to derive from these columns. So a card that reads the
  // payload prints it and a card that derives prints "Shipped": the assertion tells the two
  // apart instead of holding only while they agree.
  serve([
    {
      ...delivered,
      deliveryStatus: "Shipped",
      refundStatus: null,
      orderHeadline: {
        label: "Refund by hand",
        sentence: "Our team pays these back by hand rather than through your payment method.",
        buyerUpdate: true,
      },
    },
  ]);

  renderPage();

  const cardStatus = await screen.findByTestId("recent-order-status");
  expect(cardStatus.textContent).toBe("Refund by hand");
  // The chip's colour is a second rule and it is pinned beside the word: the delivery
  // colour belongs to a delivery word only, and this one is a money word, so the chip is
  // neutral. Forcing the chip back to deliveryClassOf would paint it shipped-blue here.
  expect(String(cardStatus.className).split(/\s+/)).toContain("bg-gray-100");
  expect(String(cardStatus.className).split(/\s+/)).toContain("text-gray-700");
  expect(cardStatus.className).not.toContain("bg-blue-100");
  expect(cardStatus.className).not.toContain("text-blue-800");
  // And the delivery word is nowhere on the card.
  expect(screen.queryByText("Shipped")).toBeNull();

  openOrdersTable();
  const cells = await screen.findAllByTestId("order-list-headline");
  cells.forEach((cell) => {
    expect(cell.textContent).toContain("Refund by hand");
    expect(cell.textContent).not.toContain("Shipped");
  });
});

it("keeps the delivery colour while the word is still a delivery word", async () => {
  // The other half of the chip rule, pinned so the conditional is measured rather than
  // described. A delivered order's headline says "Delivered", which is the delivery word
  // itself, so the chip is the green one the page has always used. Without this case the
  // neutral-chip assertion above would pass just as well if the conditional were deleted.
  serve([
    {
      ...delivered,
      deliveryStatus: "Delivered",
      refundStatus: null,
      orderHeadline: { label: "Delivered", sentence: "It arrived.", buyerUpdate: false },
    },
  ]);

  renderPage();

  const cardStatus = await screen.findByTestId("recent-order-status");
  expect(cardStatus.textContent).toBe("Delivered");
  expect(String(cardStatus.className).split(/\s+/)).toContain("bg-green-100");
  expect(String(cardStatus.className).split(/\s+/)).toContain("text-green-800");
  expect(cardStatus.className).not.toContain("bg-gray-100");
});
