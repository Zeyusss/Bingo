/**
 * @jest-environment jsdom
 */
// Row 1354's invariant, pinned from both sides.
//
// The admin order detail prints what a refund committed (page.tsx:307) and the
// reconciliation queue classifies the same order from the same field
// (refund-queue.ts / reconciliation/page.tsx rowMoney). Two readers, one field, and
// nothing said they agree: each could have started reading `refundSettledMinor`, or a
// total-minus figure, and every existing case would still have passed.
//
// So this file feeds one order to both screens and asserts the same fact twice. The
// cases are the four the column can hold: a partial refund, the whole order, a zero,
// and an amount the row does not carry. Absent and zero are separate cases on purpose -
// they are not the same statement about the money, and a screen that collapsed them
// would be answering a question it cannot see.
import { render, screen, cleanup } from "@testing-library/react";

const getMock = jest.fn();
jest.mock("apps/admin-ui/src/utils/axiosInstance", () => ({
  __esModule: true,
  default: {
    get: (...args: any[]) => getMock(...args),
    post: jest.fn(),
    patch: jest.fn(),
    put: jest.fn(),
    delete: jest.fn(),
  },
}));
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "o1" }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn() }),
}));

import OrderPage from "../../apps/admin-ui/src/app/order/[id]/page";
import ReconciliationQueuePage from "../../apps/admin-ui/src/app/dashboard/reconciliation/page";
import { formatEgp } from "../../apps/admin-ui/src/utils/format-currency";
import { DEFAULT_RECONCILIATION_REASON } from "@packages/utils/reconciliation-reason";

afterEach(() => {
  cleanup();
  jest.clearAllMocks();
});

// One order, in the units each surface is written against: the pages carry `total` in
// pounds and `refundedMinor` in piastres, which is the pair the queue compares.
const TOTAL_EGP = 500;

// The two figures the record holds, in piastres: what a refund committed, and what actually
// moved. Every surface here is driven from the same pair, because that pair is what one order
// carries - driving one column and hoping the other follows is how these two screens drifted
// apart in the first place.
type Figures = { committed?: number; settled?: number };

const orderRow = (figures: Figures) => ({
  id: "o1",
  status: "Paid",
  deliveryStatus: "Ordered",
  total: TOTAL_EGP,
  discountAmount: 0,
  createdAt: "2026-12-01T10:00:00Z",
  items: [],
  refundStatus: "refunded",
  refundedMinor: figures.committed,
  refundSettledMinor: figures.settled,
});

const queueRow = (figures: Figures) => ({
  id: "ord_01HZX9ABCDEFGH",
  status: "paid",
  total: TOTAL_EGP,
  paymentMethod: "card",
  needsReconciliationAt: new Date().toISOString(),
  reconciliationReason: DEFAULT_RECONCILIATION_REASON,
  refundStatus: "refunded",
  refundedMinor: figures.committed,
  refundSettledMinor: figures.settled,
  user: { id: "u1", name: "Nour Hassan" },
  shop: { id: "s1", name: "Cairo Bazaar" },
});

const serve = (figures: Figures) => {
  getMock.mockImplementation((url: string) =>
    String(url).includes("get-order-details")
      ? Promise.resolve({ data: { order: orderRow(figures) } })
      : Promise.resolve({
          data: { success: true, orders: [queueRow(figures)], total: 1, totalPages: 1 },
        }),
  );
};

const mountDetail = async (figures: Figures) => {
  serve(figures);
  render(<OrderPage />);
  await screen.findByText("Payment Status:");
};

// The figure the detail prints, or null when it prints none. The row itself is always
// drawn now - "None recorded on the order" is how the page says the order carries no
// refunded figure, which is the same answer as printing nothing, said out loud. The pin
// below is about the figure, not about whether the row exists: WHETHER the row is drawn,
// and what it says when there is no figure, is pinned in
// tests/unit/admin-order-header-refund-rows.spec.tsx. This file deliberately stopped
// covering that, so a green run here must not be read as evidence that the row appears.
const figurePrinted = () => {
  const label = screen.queryByText("Refunded:");
  const text = label ? (label.parentElement!.children[1] as HTMLElement).textContent : null;
  return text === "None recorded on the order" ? null : text;
};

const mountQueue = async (figures: Figures) => {
  serve(figures);
  render(<ReconciliationQueuePage />);
  // The heading renders before the read lands, so the row is what to wait for.
  await screen.findByText("Nour Hassan");
};

// What the queue says about the money on that row, in the words it uses.
const queueSays = () => {
  if (screen.queryByText("Refunded in part")) return "in part";
  if (screen.queryByText("Close as refunded")) return "in full";
  if (screen.queryByText("Refund committed, not paid out")) return "committed";
  if (screen.queryByText("Refund on record")) return "on record";
  return "nothing";
};

// What the queue's own sentence says about the money, for the shapes where it names a figure.
const queueSentence = () => {
  const match = screen.queryByText(/A refund of .* is committed on this order/);
  return match ? (match.textContent ?? "") : "";
};

// Each case names the AMOUNT both surfaces must name, and the exact sentence the detail's row
// prints for it. The qualifier ("committed, nothing settled") landed with #1528, so on this tree
// the whole sentence is assertable rather than only the figure inside it - and it should be
// asserted, because a row that stopped saying the commitment has not settled would be back to
// claiming money came back. The queue names the same amount inside its refusal.
const CASES: {
  label: string;
  figures: Figures;
  /** The amount both surfaces must name, in major units, or null when the detail names none. */
  amount: number | null;
  /** Exactly what the detail's row prints for this record. */
  detail: string | null;
  queue: "in part" | "in full" | "committed" | "on record";
}[] = [
  {
    label: "a half refund, settled",
    figures: { committed: 25000, settled: 25000 },
    amount: 250,
    detail: formatEgp(250),
    queue: "in part",
  },
  {
    label: "the whole order, settled",
    figures: { committed: 50000, settled: 50000 },
    amount: 500,
    detail: formatEgp(500),
    queue: "in full",
  },
  {
    // The shape that used to read as money that came back on both screens.
    label: "a commitment with nothing settled",
    figures: { committed: 25000, settled: 0 },
    amount: 250,
    detail: `${formatEgp(250)} committed, nothing settled`,
    queue: "committed",
  },
  {
    label: "a zero on the row",
    figures: { committed: 0, settled: 0 },
    amount: null,
    detail: null,
    queue: "on record",
  },
  {
    label: "no amount on the row",
    figures: {},
    amount: null,
    detail: null,
    queue: "on record",
  },
];

describe("the refund figure, read on both admin surfaces", () => {
  it("names the committed figure on the order detail, and only when there is one", async () => {
    for (const testCase of CASES) {
      await mountDetail(testCase.figures);
      expect({ label: testCase.label, figure: figurePrinted() }).toEqual({
        label: testCase.label,
        figure: testCase.detail,
      });
      cleanup();
    }
  });

  it("classifies the same order on the queue from the money that moved", async () => {
    for (const testCase of CASES) {
      await mountQueue(testCase.figures);
      expect({ label: testCase.label, queue: queueSays() }).toEqual({
        label: testCase.label,
        queue: testCase.queue,
      });
      cleanup();
    }
  });

  it("gives one answer about one order: the two surfaces cannot disagree", async () => {
    // The pin, restated for the two figures. The detail's row names what a refund COMMITTED
    // (and says when none of it settled); the queue decides what it may do with the money that
    // MOVED. So the two must agree on the record rather than on a boolean:
    //   - where money moved, the figure the detail prints is the settled amount, and the queue's
    //     answer is that same amount against the total;
    //   - where nothing settled, the detail names the commitment and says so, and the queue names
    //     the same commitment in its refusal and offers no control.
    // Change either side's column and this reds on that side alone.
    for (const testCase of CASES) {
      await mountDetail(testCase.figures);
      const figure = figurePrinted();
      cleanup();
      await mountQueue(testCase.figures);
      const queue = queueSays();
      const sentence = queueSentence();
      // Read before the unmount: after cleanup() the document is empty and every query answers
      // null, which is how a control assertion in this file came to be one that could not fail.
      // It asks a question queueSays() does not: how many controls the row's action cell carries
      // at all. A committed row that fell through to "Complete order" would keep queueSays() at
      // "committed" and still be caught here.
      const controls = Array.from(document.querySelectorAll("tbody tr td:last-child button")).length;
      cleanup();

      const settled = Number(testCase.figures.settled ?? 0);
      const committed = Number(testCase.figures.committed ?? 0);

      if (queue === "in full") {
        expect({ label: testCase.label, names: figure?.includes(formatEgp(TOTAL_EGP)) }).toEqual({
          label: testCase.label,
          names: true,
        });
        expect(settled).toBeGreaterThanOrEqual(TOTAL_EGP * 100);
      }
      if (queue === "in part") {
        expect({ label: testCase.label, names: figure?.includes(formatEgp(settled / 100)) }).toEqual({
          label: testCase.label,
          names: true,
        });
        expect(settled).toBeGreaterThan(0);
        expect(settled).toBeLessThan(TOTAL_EGP * 100);
      }
      if (queue === "committed") {
        // The detail names the commitment, the queue names the same commitment in its refusal,
        // and neither offers a control on money that has not moved.
        expect({ label: testCase.label, names: figure?.includes(formatEgp(committed / 100)) }).toEqual({
          label: testCase.label,
          names: true,
        });
        // Both screens name the same amount AND both say it has not been paid out: the queue in
        // its refusal, the detail in the qualifier after its figure. A person with the two open
        // side by side reads one story, which is what this pin is for.
        expect(sentence).toContain(`A refund of ${formatEgp(committed / 100)} is committed`);
        expect(sentence).toContain("none of it has settled");
        expect(figure).toContain(formatEgp(committed / 100));
        expect({ label: testCase.label, controls }).toEqual({
          label: testCase.label,
          controls: 0,
        });
        expect(settled).toBe(0);
      }
      if (queue === "on record" || queue === "nothing") {
        expect({ label: testCase.label, figure }).toEqual({ label: testCase.label, figure: null });
      }
    }
  });
});
