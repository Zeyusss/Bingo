/**
 * @jest-environment jsdom
 */
// A request that was paid left the queue the admin screen reads, so the screen could not say
// what had been sent, when, or under which reference. The read behind it answers a paid scope
// now; these cases are the screen: the fourth card is the way in, and the settled line is what
// a settled row says instead of a status pill.
//
// The negative here is the line itself, not a figure the fixture never carried: the waiting
// row below carries a settled figure, a date and a reference, and the only thing keeping the
// line off that row is the paid check. Delete that check and this case reds.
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
import { render, waitFor, cleanup, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";
import AdminWithdrawalsPage, {
  settledLine,
  decisionLine,
} from "../../apps/admin-ui/src/app/dashboard/withdrawals/page";

const http = axiosInstance as any;

const waitingRow = {
  id: "w1",
  shopId: "shop1",
  sellerId: "sel1",
  amountMinor: 45000,
  currency: "EGP",
  methodType: "vodafone",
  methodMasked: "0106 **** 4750",
  status: "approved",
  requestedAt: "2026-12-10T09:00:00.000Z",
  shopName: "Nour Crafts",
  sellerName: "Nour",
  availableMinor: 12000,
  owedMinor: 0,
  // Carried on purpose: the negative below is that the line is absent on a row that has the
  // facts for it, not that the fixture had nothing to print.
  settledMinor: 44500,
  settledAt: "2026-12-12T15:30:00.000Z",
  payoutReference: "TRX-8891",
};

const paidRow = { ...waitingRow, id: "w9", status: "paid" };

// Each scope gets its own answer, the way the two reads are two reads.
const serve = ({ waiting, paid }: { waiting: any[]; paid: any[] }) => {
  http.get.mockImplementation((url: string) =>
    Promise.resolve({
      data: {
        success: true,
        scope: String(url).includes("status=paid") ? "paid" : "waiting",
        withdrawals: String(url).includes("status=paid") ? paid : waiting,
      },
    }),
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

it("draws the settled line for a paid row once the paid card is pressed", async () => {
  serve({ waiting: [], paid: [paidRow] });
  renderPage();

  const paidCard = await screen.findByRole("button", { name: /paid/i });
  await waitFor(() => expect(paidCard.getAttribute("aria-pressed")).toBe("false"));
  paidCard.click();

  // The figure through the shared formatter, the date, and the reference the bank line
  // carries - all three on one line, which is the whole of what a settled row says.
  await waitFor(() => expect(document.body.textContent).toMatch(/settled 445\.00 EGP on/));
  expect(document.body.textContent).toContain("ref TRX-8891");
  // A settled row offers no decision, so neither button that would be refused is drawn.
  expect(screen.queryByText(/Mark paid/i)).toBeNull();
  expect(screen.queryByText(/Payout failed/i)).toBeNull();
});

it("draws no settled line on a waiting row that carries the facts for one", async () => {
  serve({ waiting: [waitingRow], paid: [] });
  renderPage();

  await waitFor(() => expect(document.body.textContent).toContain("Nour Crafts"));
  // Absence of the line itself. This row has a figure, a date and a reference; the only thing
  // that keeps the line off it is that it has not been paid.
  expect(document.body.textContent).not.toMatch(/settled/i);
});

it("says what the paid scope is once it is showing, and offers the way back", async () => {
  serve({ waiting: [], paid: [paidRow] });
  renderPage();

  const paidCard = await screen.findByRole("button", { name: /paid/i });
  paidCard.click();

  await waitFor(() => expect(paidCard.getAttribute("aria-pressed")).toBe("true"));
  // The heading sentence changes with the scope: a reader who lands on settled rows is told
  // what they are looking at, not left under the sentence about requests waiting.
  expect(document.body.textContent).toMatch(/already been paid, newest first/i);
  expect(document.body.textContent).not.toMatch(/oldest requests waiting on a decision/i);
});

it("prints the admin's sentence on the paid row itself, so a hand settlement does not read like a rail one", async () => {
  // The retired-rail case: the rail cannot have paid it, so the reference is a hand transfer's
  // and the sentence is the only part of the row that says a person moved the money. Asserted on
  // the row, not on settledLine: the line has one shape for every paid row, and the helper's only
  // other caller in the tree is this file, so a pin there is green while the screen says nothing.
  const handPaid = {
    ...paidRow,
    payoutReference: "HAND-8821",
    decisionNote: "Paid by hand from the ops account.",
  };
  serve({ waiting: [], paid: [handPaid] });
  renderPage();

  const paidCard = await screen.findByRole("button", { name: /paid/i });
  paidCard.click();

  await waitFor(() => expect(document.body.textContent).toMatch(/settled 445\.00 EGP on/));
  expect(document.body.textContent).toContain("ref HAND-8821");
  // Its own line under the settled one, in the same muted shape the declined and failed reasons
  // use under their pill.
  const sentence = await screen.findByText("Paid by hand from the ops account.");
  expect(sentence.tagName).toBe("P");
  expect(String(sentence.className).split(/\s+/)).toContain("text-xs");
  // A token, because mt-1.5 exists in this table and starts with mt-1.
  expect(sentence.className.split(/\s+/)).toContain("mt-1");
  // And it is not stated twice: the settled line is its own element and it stops at the
  // reference, so the sentence lives in exactly one place on the row.
  const line = screen.getByText(/settled 445\.00 EGP/).closest("div") as HTMLElement;
  expect(line.textContent).toContain("ref HAND-8821");
  expect(line.textContent).not.toContain("Paid by hand from the ops account.");
  expect(document.body.textContent?.match(/Paid by hand from the ops account\./g)?.length).toBe(1);
});

it("grows no second line on a settled row that has no sentence", async () => {
  // The negative: the same screen, a paid row a rail settled. Nothing to say about how the money
  // moved, so nothing is printed under the line - an empty second line would read as a sentence
  // someone chose to leave blank.
  serve({ waiting: [], paid: [{ ...paidRow, decisionNote: null }] });
  renderPage();

  const paidCard = await screen.findByRole("button", { name: /paid/i });
  paidCard.click();

  await waitFor(() => expect(document.body.textContent).toMatch(/settled 445\.00 EGP on/));
  const cell = screen.getByText(/settled 445\.00 EGP/).closest("td") as HTMLElement;
  expect(cell.querySelectorAll("p").length).toBe(0);
});

it("says the line for a paid row in one shape, and nothing for the others", () => {
  // The line itself, without the screen around it: the figure is the shared formatter's, so a
  // payout cannot print in a spelling of its own.
  // The figure and the reference are pinned exactly; the clock is the reader's own timezone,
  // so the shape is pinned rather than a particular hour.
  expect(settledLine(paidRow as any)).toMatch(
    /^settled 445\.00 EGP on \d{1,2} \w{3}, \d{2}:\d{2} \u00b7 ref TRX-8891$/,
  );
  expect(settledLine(waitingRow as any)).toBeNull();
});

// Who decided it, on the row that decided it.
//
// The queue read `decidedBy` and `decidedAt` and printed neither, so "Approved" was a state with
// nobody behind it on the screen that sends money. These cases pin the sentence and the two shapes
// it has to survive: an admin account that is gone, and a row nobody has decided yet.
describe("the decision line", () => {
  const base = {
    id: "w1",
    shopId: "shop_a",
    sellerId: "sell_1",
    amountMinor: 45000,
    status: "approved",
    decidedAt: "2027-01-02T08:30:00.000Z",
    decidedBy: "admin_a",
    decidedByName: "Nour",
  };

  it("names the admin and the day on an approved row", () => {
    const line = decisionLine(base as any)!;
    expect(line).toContain("approved");
    expect(line).toContain("Nour");
    expect(line).toMatch(/on \d{1,2} [A-Z][a-z]{2}, \d{2}:\d{2}/);
  });

  it("says declined on a refused row, in the same words the queue uses", () => {
    const line = decisionLine({ ...base, status: "declined" } as any)!;
    expect(line).toContain("declined");
    expect(line).toContain("Nour");
  });

  it("says who approved it on a row whose rail sent the money back, and never declined", () => {
    // A `failed` row is one that was approved and whose transfer came back. The block above the line
    // already says the money returned, so this line carries the approval - and a line that said
    // "declined" here would name the approving admin as the one who refused it. No case covered
    // `failed` at all, which is how the arm lived.
    const line = decisionLine({ ...base, status: "failed" } as any)!;
    expect(line).toContain("approved");
    expect(line).not.toContain("declined");
    expect(line).toContain("Nour");
    expect(line).toMatch(/on \d{1,2} [A-Z][a-z]{2}, \d{2}:\d{2}/);
  });

  it("keeps the day and says the account is gone rather than printing the id", () => {
    const line = decisionLine({ ...base, decidedByName: null } as any)!;
    expect(line).toContain("no longer exists");
    expect(line).not.toContain("admin_a");
    expect(line).toMatch(/on \d{1,2} [A-Z][a-z]{2}, \d{2}:\d{2}/);
  });

  it("says nothing on a row nobody has decided", () => {
    expect(decisionLine({ ...base, status: "pending", decidedAt: null, decidedBy: null, decidedByName: null } as any)).toBeNull();
  });
});
