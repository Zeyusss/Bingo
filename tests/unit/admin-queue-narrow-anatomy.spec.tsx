/**
 * @jest-environment jsdom
 */
// The two admin queues have a second anatomy below 1366.
//
// Both screens are tables of seven and five cells, and both were drawn at 1024 inside a 632
// card. Measured on the rendered DOM: the reconciliation table's seven cells are 926px of
// content, so 344px of it sat behind the pinned decision column - three of the seven headings
// covered - and the expiry table did not scroll at all, it squeezed its decision column to 128px
// and wrapped its reason sentence into fourteen one-to-three-word lines.
//
// Below the breakpoint each row is a block instead: the facts at the card's full width and the
// decision inside the block. These cases pin the two things that make it a fix rather than a
// restyle - the control a person needs is inside the block, and the wide table is not in the
// document beside it, so there is one control per decision and one id per label.
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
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

import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";
import ReconciliationQueuePage from "../../apps/admin-ui/src/app/dashboard/reconciliation/page";

const http = axiosInstance as any;

/** The hook asks one question - "(max-width: 1439px)" - so the viewport is that answer. */
const setViewport = (width: number) => {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: (query: string) => {
      const max = Number(/max-width:\s*(\d+)px/.exec(query)?.[1] ?? 0);
      return {
        matches: max > 0 && width <= max,
        media: query,
        onchange: null,
        addEventListener: jest.fn(),
        removeEventListener: jest.fn(),
        addListener: jest.fn(),
        removeListener: jest.fn(),
        dispatchEvent: jest.fn(),
      };
    },
  });
};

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

const queueRow = {
  id: "0e0f0011-aaaa-bbbb-cccc-000000000001",
  status: "pending",
  total: 487.5,
  paymentMethod: "card",
  refundStatus: null,
  refundedMinor: 0,
  needsReconciliationAt: new Date(Date.now() - 51 * 86_400_000).toISOString(),
  createdAt: new Date(Date.now() - 60 * 86_400_000).toISOString(),
  reconciliationKind: "lost_claim",
  reconciliationReason: "LOST_CLAIM_RECONCILIATION_REASON",
  user: { id: "u1", name: "Nour Hassan" },
  shop: { id: "s1", name: "Bilbeis Home Supplies" },
};

afterEach(() => {
  jest.clearAllMocks();
  // @ts-expect-error the property is optional on window
  delete window.matchMedia;
});

describe("the expiry queue below the breakpoint", () => {
  it("draws the row as a block, with the decision and its draft panel inside it", () => {
    setViewport(632);
    render(<ReconciliationWorkQueue items={[workRow()]} now={now} onTake={jest.fn()} onDecide={jest.fn()} />);

    const block = screen.getByTestId("work-item-block-wi_1");
    // One anatomy in the document, not two: the table is not rendered beside the block.
    expect(document.querySelector("table")).toBeNull();

    // The reason - the column that was 154px and wrapped to fourteen lines - is in the block,
    // in full, as its own sentence.
    expect(block.textContent).toContain("ORD-1001");
    expect(block.textContent).toContain("still reported this order's payment as open");

    // The control is inside the block, and opening the draft puts the panel there too.
    const open = Array.from(block.querySelectorAll("button")).find((button) =>
      (button.textContent ?? "").includes("Record what the payment did"),
    ) as HTMLButtonElement;
    expect(open).toBeTruthy();
    fireEvent.click(open);

    const panel = block.querySelector('[role="radiogroup"]');
    expect(panel).toBeTruthy();
    expect(panel!.getAttribute("aria-label")).toBe("What the payment did");
    expect(block.querySelector("textarea")).toBeTruthy();
    // The row that cannot take an option still says why, rather than hiding it.
    expect(block.textContent).toContain("No refund is on this order's record.");

    // The open row is identifiable from its header alone: a marker says which row is being
    // edited, so a reader who did not click is not left guessing why one row shows radios and
    // another a button. It names the state, not the act.
    expect(block.textContent).toContain("Choosing");
    expect(block.textContent).not.toContain("Recording this row");
  });

  // The marker as a dark fill was the same chip as the Record decision button, and the defect
  // only appeared in one state: with a decision chosen and a note long enough to enable that
  // button, the block showed two dark chips about 200px apart and only one was pressable. So
  // the assertion is the pair, in all three states, and it is the pair that matters - a marker
  // that is merely grey next to a button that is not dark would pass a one-sided test.
  it("keeps the open-row marker the quieter object in all three states of the draft", () => {
    setViewport(632);
    render(<ReconciliationWorkQueue items={[workRow()]} now={now} onTake={jest.fn()} onDecide={jest.fn()} />);
    const block = screen.getByTestId("work-item-block-wi_1");

    const marker = () =>
      Array.from(block.querySelectorAll("span")).find((span) => (span.textContent ?? "").trim() === "Choosing");
    const record = () =>
      Array.from(block.querySelectorAll("button")).find((button) => (button.textContent ?? "").trim() === "Record decision");

    const quieter = (state: string) => {
      const chip = marker();
      expect(chip).toBeTruthy();
      const className = chip!.className;
      expect({ state, actionFill: className.includes("bg-gray-900") }).toEqual({ state, actionFill: false });
      expect({ state, actionInk: className.includes("text-white") }).toEqual({ state, actionInk: false });
      expect(className).toContain("bg-gray-50");
      expect(className).toContain("border-gray-300");
      expect(className).toContain("text-gray-900");
      const button = record();
      if (button && !button.hasAttribute("disabled")) {
        expect({ state, actionIsDark: button.className.includes("bg-gray-900") }).toEqual({
          state,
          actionIsDark: true,
        });
      }
    };

    fireEvent.click(
      Array.from(block.querySelectorAll("button")).find((button) =>
        (button.textContent ?? "").includes("Record what the payment did"),
      ) as HTMLButtonElement,
    );
    quieter("nothing chosen");
    expect(record()!.hasAttribute("disabled")).toBe(true);

    fireEvent.click(block.querySelector('input[type="radio"]') as HTMLInputElement);
    quieter("a decision chosen, no note");
    expect(record()!.hasAttribute("disabled")).toBe(true);

    fireEvent.change(block.querySelector("textarea") as HTMLTextAreaElement, {
      target: { value: "The provider shows the capture on the 8th; the shop was refunded in cash." },
    });
    expect(record()!.hasAttribute("disabled")).toBe(false);
    quieter("a decision chosen and a note long enough to enable the button");
    // One word, one state: it does not grow a second word for "chosen but not recorded".
    expect((marker()!.textContent ?? "").trim()).toBe("Choosing");
  });

  it("keeps the table, unchanged, at a width where it fits", () => {
    setViewport(1440);
    render(<ReconciliationWorkQueue items={[workRow()]} now={now} onTake={jest.fn()} onDecide={jest.fn()} />);

    expect(screen.getByTestId("work-item-wi_1")).toBeTruthy();
    expect(screen.queryByTestId("work-item-block-wi_1")).toBeNull();
    expect(document.querySelectorAll("thead th")).toHaveLength(5);
  });
});

describe("the reconciliation queue below the breakpoint", () => {
  const serve = () => {
    http.get.mockResolvedValue({ data: { success: true, orders: [queueRow], total: 1, totalPages: 1 } });
  };

  it("draws the row as a block with its money, its wait and its decision", async () => {
    setViewport(632);
    serve();
    render(<ReconciliationQueuePage />);

    const block = await waitFor(() => screen.getByTestId(`reconciliation-block-${queueRow.id}`));
    expect(document.querySelector("table")).toBeNull();
    expect(block.textContent).toContain("Nour Hassan");
    expect(block.textContent).toContain("Bilbeis Home Supplies");
    expect(block.textContent).toContain("487.50 EGP");
    expect(block.textContent).toContain("51 d");
    // Every fact in the block carries its label, including the one the table gets from its header.
    for (const label of ["Order", "Total", "Buyer", "Shop", "Method", "Waiting"]) {
      expect(block.textContent).toContain(label);
    }
    // The wait is a pill in the block, from the same renderer that prints the bare figure in the
    // table - one function, two anatomies.
    expect(block.querySelector(".rounded-full")?.textContent).toBe("51 d");
    // The decision, inside the block, and the reason it exists beside it.
    expect(block.textContent).toContain("Completion did not go through");
    expect(Array.from(block.querySelectorAll("button")).some((b) => (b.textContent ?? "").includes("Complete order"))).toBe(true);
  });

  it("keeps the seven-column table at a width where all seven cells fit", async () => {
    setViewport(1440);
    serve();
    render(<ReconciliationQueuePage />);

    // The loading row is a single cell spanning the table, so the wait is for a real row.
    await waitFor(() =>
      expect(document.querySelectorAll("tbody tr")[0]?.querySelectorAll("td")).toHaveLength(7),
    );
    expect(document.querySelectorAll("thead th")).toHaveLength(7);
    // The same wait in the table's own shape: no pill, because a pill needs room beside it.
    const cells = Array.from(document.querySelectorAll("tbody tr")[0].querySelectorAll("td"));
    const waitCell = cells[5];
    expect((waitCell.textContent ?? "").trim()).toBe("51 d");
    expect(waitCell.querySelector(".rounded-full")).toBeNull();
    expect(screen.queryByTestId(`reconciliation-block-${queueRow.id}`)).toBeNull();
    // The heading the narrow pass settled: the column records a decision, and the sibling queue
    // already calls it that.
    expect(document.querySelectorAll("thead th")[6].textContent?.trim()).toBe("Decision");
  });
});
