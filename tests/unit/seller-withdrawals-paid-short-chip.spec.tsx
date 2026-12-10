/**
 * @jest-environment jsdom
 */
// A payout that arrived short still carried the chip "Paid" in the status column. The only
// trace of the difference was a sentence inside the amount cell, and the chip is what a
// seller scans down the column: the row said the money had gone and the amount said part of
// it had not, on the same line. The chip now says which of the two it is.
//
// The colour is the emerald this page already ships for a paid row, not amber: "Waiting" is
// amber in that column and means nobody has decided yet. A settled-short payout is decided
// and the money moved, so the same colour would carry two opposite meanings on the one signal
// the seller looks for. The amber on the row belongs to the remainder clause of the amount
// sub-line alone - the figure that did not arrive - and the requested amount before it stays
// in the gray the rest of that sub-line uses.
jest.mock("apps/seller-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(""),
  usePathname: () => "/dashboard/withdrawals",
}));
jest.mock("react-hot-toast", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

import { render, waitFor, cleanup } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import axiosInstance from "apps/seller-ui/src/utils/axiosInstance";
import WithdrawalsPage, { STATUS } from "../../apps/seller-ui/src/app/(routes)/dashboard/withdrawals/page";

const http = axiosInstance as any;

// The classes the page ships, written out here rather than imported: a test that read them
// from the component would pass whatever the component happened to say.
const PAID_EMERALD = "bg-emerald-50 text-emerald-700 ring-emerald-200";
const CHIP_CLASSES: Record<string, string> = {
  pending: "bg-amber-50 text-amber-700 ring-amber-200",
  approved: "bg-blue-50 text-blue-700 ring-blue-200",
  paid: PAID_EMERALD,
  declined: "bg-rose-50 text-rose-700 ring-rose-200",
  cancelled: "bg-gray-100 text-gray-600 ring-gray-200",
  failed: "bg-orange-50 text-orange-700 ring-orange-200",
};
const CHIP_LABELS: Record<string, string> = {
  pending: "Waiting",
  approved: "Approved",
  paid: "Paid",
  declined: "Declined",
  cancelled: "Cancelled",
  failed: "Payout failed",
};
const SUB_LINE_GRAY = "mt-0.5 block text-xs font-normal text-gray-500";
const AMBER_REMAINDER = "font-medium text-amber-700";

const serve = (requests: any[]) => {
  http.get.mockImplementation((url: string) => {
    if (url.includes("/seller/wallet")) {
      return Promise.resolve({
        data: {
          success: true,
          wallet: {
            currency: "EGP",
            pendingRequestMinor: 0,
            availableMinor: 0,
            owedMinor: 0,
            withdrawalsOpen: false,
          },
          statement: [],
        },
      });
    }
    if (url.includes("/payout-destinations")) return Promise.resolve({ data: { destinations: [] } });
    return Promise.resolve({ data: { withdrawals: requests } });
  });
};

const renderPage = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <WithdrawalsPage />
    </QueryClientProvider>,
  );
};

const row = (over: Record<string, any>) => ({
  id: over.id,
  amountMinor: 45000,
  currency: "EGP",
  status: "paid",
  methodMasked: "•••• 4417",
  requestedAt: "2026-12-08T09:15:00.000Z",
  settledAt: "2026-12-08T11:15:00.000Z",
  payoutReference: "PMB-778812",
  ...over,
});

// One element per request row. A refused approval also renders a second <tr> for its
// sentence, and that one has no chip, so the chip is what tells a row apart from its note.
const rowsOf = (container: HTMLElement): HTMLElement[] =>
  (Array.from(container.querySelectorAll("tbody tr")) as HTMLElement[]).filter(
    (tr) => tr.querySelector("span.rounded-full") !== null,
  );
const chipOf = (tr: HTMLElement): HTMLElement => tr.querySelector("span.rounded-full") as HTMLElement;
// The chip is a span with font-medium and, when it is amber, text-amber-700 too. The remainder
// span is the only other element with both, so the chip is excluded by its own rounded-full.
const amberRemaindersOf = (tr: HTMLElement): HTMLElement[] =>
  (Array.from(tr.querySelectorAll("span")) as HTMLElement[]).filter(
    (span) =>
      span.classList.contains("font-medium") &&
      span.classList.contains("text-amber-700") &&
      !span.classList.contains("rounded-full"),
  );
const subLineOf = (tr: HTMLElement): HTMLElement =>
  (Array.from(tr.querySelectorAll("span")) as HTMLElement[]).find(
    (span) => (span.textContent ?? "").startsWith("of ") && span.classList.contains("block"),
  ) as HTMLElement;

afterEach(cleanup);

describe("a paid row that settled short on the seller's withdrawals page", () => {
  it("chips it Paid short in the emerald this page already ships for a paid row", async () => {
    serve([row({ id: "r1", amountMinor: 45000, settledMinor: 40000 })]);
    const { container } = renderPage();
    await waitFor(() => expect(container.textContent).toContain("Paid short"));

    const rows = rowsOf(container);
    expect(rows).toHaveLength(1);
    const chip = chipOf(rows[0]);
    expect(chip.textContent).toBe("Paid short");
    // The shipped emerald, verbatim, and no new class of its own.
    expect(chip.className).toContain(PAID_EMERALD);
    expect(chip.className).not.toContain("amber");
    // The word "Paid" alone is gone from the column: a row that settled short never reads as
    // a plain paid one, which is the reading this row exists to stop.
    const labels = rows.map((tr) => chipOf(tr).textContent);
    expect(labels).not.toContain("Paid");
  });

  it("leaves the chip at Paid when the rail paid what was asked, paid more, or has not said", async () => {
    serve([
      row({ id: "r2", amountMinor: 45000, settledMinor: 45000 }),
      row({ id: "r3", amountMinor: 30000, settledMinor: 30500 }),
      row({ id: "r4", amountMinor: 45000, settledMinor: null }),
    ]);
    const { container } = renderPage();
    await waitFor(() => expect(container.textContent).toContain("305.00 EGP"));

    const rows = rowsOf(container);
    expect(rows.map((tr) => chipOf(tr).textContent)).toEqual(["Paid", "Paid", "Paid"]);
    rows.forEach((tr) => {
      expect(chipOf(tr).className).toContain(PAID_EMERALD);
      expect(chipOf(tr).className).not.toContain("amber");
    });
    expect(container.textContent ?? "").not.toContain("Paid short");
  });

  it("puts the amber on the remainder clause only, and leaves the requested figure in gray", async () => {
    serve([row({ id: "r5", amountMinor: 45000, settledMinor: 40000 })]);
    const { container } = renderPage();
    await waitFor(() => expect(container.textContent).toContain("was not paid out"));

    const rows = rowsOf(container);
    expect(rows).toHaveLength(1);
    const amber = amberRemaindersOf(rows[0]);
    expect(amber).toHaveLength(1);
    expect(amber[0].className).toBe(AMBER_REMAINDER);
    expect(amber[0].textContent).toBe("50.00 EGP was not paid out");
    // The requested amount is outside the amber span, not inside it: the amber is the figure
    // that did not arrive, and the context before it is not news.
    expect(amber[0].textContent).not.toContain("requested");

    const subLine = subLineOf(rows[0]);
    expect(subLine.className).toBe(SUB_LINE_GRAY);
    expect(subLine.textContent).toBe("of 450.00 EGP requested · 50.00 EGP was not paid out");
    // The row still leads with what arrived - the amber does not replace that figure.
    expect(rows[0].textContent).toContain("400.00 EGP");
  });

  it("does not paint the over-settled sentence amber", async () => {
    serve([row({ id: "r6", amountMinor: 30000, settledMinor: 30500 })]);
    const { container } = renderPage();
    await waitFor(() => expect(container.textContent).toContain("5.00 EGP more than you asked for"));

    const rows = rowsOf(container);
    expect(rows).toHaveLength(1);
    expect(amberRemaindersOf(rows[0])).toHaveLength(0);
    expect(subLineOf(rows[0]).className).toBe(SUB_LINE_GRAY);
    expect(subLineOf(rows[0]).textContent).toBe("of 300.00 EGP requested · 5.00 EGP more than you asked for");
    expect(chipOf(rows[0]).textContent).toBe("Paid");
  });

  it("still says Did not pay for an approved request whose pay attempt was refused", async () => {
    serve([
      row({ id: "r7", status: "approved", amountMinor: 45000, settledMinor: null, payRefusedAt: "2026-12-08T12:00:00.000Z" }),
    ]);
    const { container } = renderPage();
    await waitFor(() => expect(container.textContent).toContain("Did not pay"));

    const rows = rowsOf(container);
    expect(rows).toHaveLength(1);
    expect(chipOf(rows[0]).textContent).toBe("Did not pay");
    // The chip wears the shipped failed treatment, not the waiting amber it used to: in this
    // column amber is "Waiting" and means nobody has decided yet, and a refused payout is decided
    // and came back from the rail. Named from STATUS rather than retyped, so the assertion and the
    // chip cannot drift apart the next time that treatment changes - which is the mistake this
    // case is repairing, since the class moved and the assertion did not.
    expect(chipOf(rows[0]).className).toContain(STATUS.failed.className);
    expect(container.textContent ?? "").not.toContain("Paid short");
    expect(amberRemaindersOf(rows[0])).toHaveLength(0);
  });

  it("chips Paid short exactly when the row is paid and settled below the request", async () => {
    // The property, over every status the column can show and every direction a settlement
    // can take. The expected label and class are written here from the rule, not read from
    // the component, so a change to the rule has to change this table too.
    const statuses = ["paid", "approved", "pending", "declined", "cancelled", "failed"];
    // Five directions a settlement can take: the field absent from the payload, present and
    // null, below the request, equal to it, above it. The row type is settledMinor?: number |
    // null and the guard is `!= null`, so absent is a case of its own and not the null one.
    const settlements: Array<{ name: string; settledMinor?: number | null }> = [
      { name: "absent" },
      { name: "null", settledMinor: null },
      { name: "below", settledMinor: 40000 },
      { name: "equal", settledMinor: 45000 },
      { name: "above", settledMinor: 50000 },
    ];
    const served: any[] = [];
    const expected: Array<{ label: string; className: string }> = [];
    statuses.forEach((status) => {
      settlements.forEach((settlement) => {
        const servedRow: Record<string, any> = row({ id: `${status}-${settlement.name}`, status, amountMinor: 45000 });
        if ("settledMinor" in settlement) servedRow.settledMinor = settlement.settledMinor;
        served.push(servedRow);
        const short = status === "paid" && servedRow.settledMinor != null && servedRow.settledMinor < 45000;
        expected.push({
          label: short ? "Paid short" : CHIP_LABELS[status],
          className: short ? PAID_EMERALD : CHIP_CLASSES[status],
        });
      });
    });

    // Six statuses against five settlement directions; the expected row count is the length
    // of the table built above, so adding a direction cannot leave the assertion behind.
    expect(served).toHaveLength(statuses.length * settlements.length);
    serve(served);
    const { container } = renderPage();
    await waitFor(() => expect(rowsOf(container)).toHaveLength(served.length));

    const rows = rowsOf(container);
    rows.forEach((tr, i) => {
      const chip = chipOf(tr);
      expect([served[i].id, chip.textContent]).toEqual([served[i].id, expected[i].label]);
      expect([served[i].id, chip.className.includes(expected[i].className)]).toEqual([served[i].id, true]);
      // Nothing on a paid-short chip is amber, whatever else changed: amber in this column
      // means waiting.
      expect([served[i].id, chip.className.includes("amber")]).toEqual([
        served[i].id,
        expected[i].className.includes("amber"),
      ]);
      // And the amber remainder appears on exactly the short settlements of paid rows.
      const short = served[i].status === "paid" && served[i].settledMinor != null && served[i].settledMinor < 45000;
      expect([served[i].id, amberRemaindersOf(tr).length]).toEqual([served[i].id, short ? 1 : 0]);
    });

    // The settled figure is the one thing both guards exist for, and this is where the
    // guard is pinned rather than the coercion inside the sentence. A row with no settled
    // figure - absent from the payload, or present and null - has nothing to compare
    // against the request, so the sub-line that does the comparing must not render at all.
    // Loosen the amount cell's `!= null` to `!== null` and an absent figure reaches the
    // arithmetic: the sentence reads a dash of 450.00 EGP requested, a dot, a dash more
    // than you asked for - a claim about the money made out of nothing. The field cannot
    // arrive absent today (`withdrawalView` maps it through `row.settledMinor ?? null`), so
    // this is a defence against a future writer, and it is unpinned unless asserted here.
    // The loop below has nothing to check if the table loses its no-figure shapes, and the
    // row count above cannot notice: it is computed from the table, so it adapts to a table
    // that has shrunk. Pin the invariant the loop depends on instead - every status carries
    // both no-figure directions, the field absent from the payload and the field present
    // and null - so a table that drops either one reds here rather than passing quietly.
    const rowsWithoutFigure = served.filter((r) => r.settledMinor == null);
    expect(rowsWithoutFigure).toHaveLength(statuses.length * 2);

    rows.forEach((tr, i) => {
      if (served[i].settledMinor != null) return;
      expect([served[i].id, subLineOf(tr)]).toEqual([served[i].id, undefined]);
    });
  });
});
