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

const orderRow = (refundedMinor: number | undefined) => ({
  id: "o1",
  status: "Paid",
  deliveryStatus: "Ordered",
  total: TOTAL_EGP,
  discountAmount: 0,
  createdAt: "2026-12-01T10:00:00Z",
  items: [],
  refundStatus: "refunded",
  refundedMinor,
});

const queueRow = (refundedMinor: number | undefined) => ({
  id: "ord_01HZX9ABCDEFGH",
  status: "paid",
  total: TOTAL_EGP,
  paymentMethod: "card",
  needsReconciliationAt: new Date().toISOString(),
  reconciliationReason: DEFAULT_RECONCILIATION_REASON,
  refundStatus: "refunded",
  refundedMinor,
  user: { id: "u1", name: "Nour Hassan" },
  shop: { id: "s1", name: "Cairo Bazaar" },
});

const serve = (refundedMinor: number | undefined) => {
  getMock.mockImplementation((url: string) =>
    String(url).includes("get-order-details")
      ? Promise.resolve({ data: { order: orderRow(refundedMinor) } })
      : Promise.resolve({
          data: { success: true, orders: [queueRow(refundedMinor)], total: 1, totalPages: 1 },
        }),
  );
};

const mountDetail = async (refundedMinor: number | undefined) => {
  serve(refundedMinor);
  render(<OrderPage />);
  await screen.findByText("Payment Status:");
};

// The figure the detail prints, or null when it prints none. The row itself is always
// drawn now - "None recorded on the order" is how the page says the order carries no
// refunded figure,
// which is the same answer as printing nothing, said out loud. The pin below is about the
// figure, not about whether the row exists: WHETHER the row is drawn, and what it says
// when there is no figure, is pinned in tests/unit/admin-order-header-refund-rows.spec.tsx.
// This file deliberately stopped covering that, so a green run here must not be read as
// evidence that the row appears.
const figurePrinted = () => {
  const label = screen.queryByText("Refunded:");
  const text = label ? (label.parentElement!.children[1] as HTMLElement).textContent : null;
  return text === "None recorded on the order" ? null : text;
};

const mountQueue = async (refundedMinor: number | undefined) => {
  serve(refundedMinor);
  render(<ReconciliationQueuePage />);
  // The heading renders before the read lands, so the row is what to wait for.
  await screen.findByText("Nour Hassan");
};

// What the queue says about the money on that row, in the words it uses.
const queueSays = () => {
  if (screen.queryByText("Refunded in part")) return "in part";
  if (screen.queryByText("Close as refunded")) return "in full";
  if (screen.queryByText("Refund on record")) return "on record";
  return "nothing";
};

const CASES: {
  label: string;
  refundedMinor: number | undefined;
  figure: number | null;
  queue: "in part" | "in full" | "on record";
}[] = [
  { label: "a half refund", refundedMinor: 25000, figure: 250, queue: "in part" },
  { label: "the whole order", refundedMinor: 50000, figure: 500, queue: "in full" },
  { label: "a zero on the row", refundedMinor: 0, figure: null, queue: "on record" },
  { label: "no amount on the row", refundedMinor: undefined, figure: null, queue: "on record" },
];

describe("the refund figure, read on both admin surfaces", () => {
  it("prints the committed figure on the order detail, and only when there is one", async () => {
    for (const testCase of CASES) {
      await mountDetail(testCase.refundedMinor);
      // The row names the figure as the commitment it is, and says nothing has settled on these
      // rows: the comparison is on the amount, the qualifier is the row's own words.
      expect(figurePrinted()).toBe(
        testCase.figure === null ? null : `${formatEgp(testCase.figure)} committed, nothing settled`,
      );
      cleanup();
    }
  });

  it("classifies the same order on the queue from the same field", async () => {
    for (const testCase of CASES) {
      await mountQueue(testCase.refundedMinor);
      expect(queueSays()).toBe(testCase.queue);
      cleanup();
    }
  });

  it("gives one answer about one order: the two surfaces cannot disagree", async () => {
    // The pin. Whatever either screen reads, these two readings of one payload have to
    // describe the same money: an amount is printed exactly when the queue sees money
    // that came back, and when the queue calls it the whole order, the figure printed is
    // the whole order. Change one side's field and this reds on that side alone.
    for (const testCase of CASES) {
      await mountDetail(testCase.refundedMinor);
      const figure = figurePrinted();
      cleanup();
      await mountQueue(testCase.refundedMinor);
      const queue = queueSays();
      cleanup();

      expect(figure !== null).toBe(queue === "in part" || queue === "in full");
      if (queue === "in full") {
        expect(figure).toBe(`${formatEgp(TOTAL_EGP)} committed, nothing settled`);
      }
    }
  });
});
