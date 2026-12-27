/**
 * @jest-environment jsdom
 */
// The expiry queue is a five-cell table drawn inside a 632 card. Below 1440 the cells were
// squeezed rather than stacked: the decision column came down to about 128px and the reason
// sentence wrapped into a column of one-to-three-word lines.
//
// The fix is the one the reconciliation queue already carries - the same table, with
// max-[1439px]: classes that turn each row into a labelled block below the breakpoint, so the
// head is hidden and each fact carries its own word. These cases pin the facts a person needs
// rather than the markup that produces them: every fact and the control are in the row, there
// is one control per decision, and each fact is named on the row itself because the head is
// hidden there.
import { fireEvent, render, screen } from "@testing-library/react";
import { ReconciliationWorkQueue, type WorkItemRow } from "../../apps/admin-ui/src/app/dashboard/reconciliation-work/page";

jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), refresh: jest.fn() }),
  useSearchParams: () => new URLSearchParams(""),
  usePathname: () => "/dashboard/reconciliation-work",
}));
jest.mock("react-hot-toast", () => ({ toast: { success: jest.fn(), error: jest.fn() } }));

const now = new Date("2026-12-09T02:00:00Z");

const workRow = (overrides: Partial<WorkItemRow> = {}): WorkItemRow => ({
  id: "wi_1",
  subjectId: "ORD-1001",
  queue: "order_expiry",
  reasonCode: "payment_unconfirmed_at_expiry",
  ownerId: null,
  dueAt: "2026-12-09T01:00:00Z",
  createdAt: "2026-12-09T01:00:00Z",
  options: [
    { decision: "payment_taken", label: "The payment was taken", sentence: "This completes the order.", enabled: true, disabledReason: null, refundAmountMinor: null },
    { decision: "no_payment_taken", label: "No payment was taken", sentence: "This cancels the order.", enabled: true, disabledReason: null, refundAmountMinor: null },
    { decision: "payment_refunded", label: "The money went back", sentence: "This cancels it as refunded.", enabled: false, disabledReason: "No refund is on this order's record.", refundAmountMinor: null },
    { decision: "still_unknown", label: "Still unknown", sentence: "This holds the row open.", enabled: true, disabledReason: null, refundAmountMinor: null },
  ],
  order: {
    id: "order_1",
    status: "pending",
    total: 1250,
    paymentMethod: "card",
    user: { id: "buyer_1", name: "Nour Hassan" },
    shop: { id: "shop_1", name: "Bilbeis Home Supplies" },
  },
  ...overrides,
});

const renderQueue = (rows: WorkItemRow[]) =>
  render(<ReconciliationWorkQueue items={rows} now={now} onTake={jest.fn()} onDecide={jest.fn()} />);

const openRow = (row: HTMLElement) => {
  const open = Array.from(row.querySelectorAll("button")).find((button) =>
    (button.textContent ?? "").includes("Record what the payment did"),
  ) as HTMLButtonElement;
  expect(open).toBeTruthy();
  fireEvent.click(open);
};

describe("the expiry queue below the breakpoint", () => {
  it("keeps every fact of the row and the control that decides it in the row itself", () => {
    renderQueue([workRow()]);

    const row = screen.getByTestId("work-item-wi_1");
    // The order, the reason in full, the due date and who owns it: the four facts the row is
    // read for, all in the row rather than in a head that is hidden below the breakpoint.
    expect(row.textContent).toContain("ORD-1001");
    expect(row.textContent).toContain("still reported this order's payment as open");
    expect(row.textContent).toContain("Nour Hassan");
    expect(row.textContent).toMatch(/overdue|due/i);
    // The control is in the row, and opening it puts the decision panel there too.
    openRow(row);
    const panel = row.querySelector('[role="radiogroup"]');
    expect(panel).toBeTruthy();
    expect(panel!.getAttribute("aria-label")).toBe("What the payment did");
    // An option this order cannot take still says why, rather than disappearing.
    expect(row.textContent).toContain("No refund is on this order's record.");
  });

  it("names each fact on the row itself, because the head is hidden below the breakpoint", () => {
    // This one is a structural pin and it is written as one: jsdom does not lay anything out, so
    // the only way to assert that a fact is labelled when the head is hidden is to read the two
    // mechanisms that do it - the head's hide and the cell's own word.
    renderQueue([workRow()]);

    const head = document.querySelector("thead") as HTMLElement;
    expect(String(head.className).split(/\s+/)).toContain("max-[1439px]:hidden");

    const row = screen.getByTestId("work-item-wi_1");
    const labelled = Array.from(row.querySelectorAll("td")).map((cell) => cell.className).join(" ");
    expect(labelled).toContain("before:content-['Why']");
    expect(labelled).toContain("before:content-['Owner:']");
  });

  it("keeps one control per decision, so two rows cannot answer each other", () => {
    renderQueue([workRow(), workRow({ id: "wi_2", subjectId: "ORD-1002" })]);

    const first = screen.getByTestId("work-item-wi_1");
    const second = screen.getByTestId("work-item-wi_2");
    openRow(first);

    expect(first.querySelectorAll('[role="radiogroup"]')).toHaveLength(1);
    expect(second.querySelectorAll('[role="radiogroup"]')).toHaveLength(0);
    // And the row that was not opened still offers its own single control.
    const secondButtons = Array.from(second.querySelectorAll("button")).filter((button) =>
      (button.textContent ?? "").includes("Record what the payment did"),
    );
    expect(secondButtons).toHaveLength(1);
  });

  it("keeps the table and its five headings in the document, at both widths", () => {
    renderQueue([workRow()]);

    const headings = Array.from(document.querySelectorAll("thead th")).map((th) =>
      (th.textContent ?? "").trim(),
    );
    expect(headings).toEqual(["Order", "Why it is here", "Due", "Owner", "Decision"]);
  });
});
