// The admin orders list's second line, answered by the server.
//
// The row: the list renders one pill and nothing under it, so a row whose refund the provider
// refused was indistinguishable from a row where no refund was ever attempted - on the screen of
// the person who has to act on it. The buyer's page does not have this problem because the failure
// lands in `failureCaveat` under its Paid word.
//
// The word is not the defect and is not touched: a refused refund leaves the money where it was,
// so "Paid" is still true and `refundWordInsteadOfPaid` deliberately keeps it. What is missing is
// the second fact, and it comes from `refundProviderRefusedAt` - the timestamp the refusal wrote -
// which was not in the select at all. Prisma is mocked with a fake that returns only the selected
// columns, so a missing select column fails here instead of looking like a working one.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: { get: jest.fn(), set: jest.fn(), del: jest.fn() } }));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    orders: { findMany: jest.fn().mockResolvedValue([]), count: jest.fn().mockResolvedValue(0) },
  },
}));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

import prisma from "@packages/libs/prisma";
import { getAdminOrders } from "../../apps/order-service/src/controllers/order";
import { PROVIDER_REFUSED_REFUND_OPERATOR_LINE } from "../../packages/utils/operator-refund-copy";
import { refundLabelFor } from "../../packages/utils/refund-copy";

const db = prisma as any;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const selectFrom = (row: Record<string, any>, select?: Record<string, any>) => {
  if (!select) return { ...row };
  const out: Record<string, any> = {};
  for (const key of Object.keys(select)) {
    if (select[key] === true) out[key] = row[key];
    else if (select[key] && typeof select[key] === "object") out[key] = row[key];
  }
  return out;
};

const run = async (rows: any[]) => {
  db.orders.findMany.mockImplementation(async (args: any) =>
    rows.map((row) => selectFrom(row, args?.select)),
  );
  db.orders.count.mockResolvedValue(rows.length);
  const res = makeRes();
  await getAdminOrders({ query: {} } as any, res, jest.fn());
  const payload = res.json.mock.calls[0][0];
  const byId = (id: string) => payload.orders.find((o: any) => o.id === id);
  return { payload, byId, select: db.orders.findMany.mock.calls[0][0].select };
};

const order = (id: string, extra: Record<string, any>) => ({
  id,
  total: 1000,
  status: "Paid",
  isDeleted: false,
  paymentMethod: "Credit Card",
  platformFeeMinor: 10000,
  createdAt: new Date("2026-12-01T10:00:00.000Z"),
  refundStatus: null,
  refundedMinor: null,
  refundSettledMinor: null,
  refundUnattributedAt: null,
  refundProviderRefusedAt: null,
  needsReconciliationAt: null,
  fundsFrozenAt: null,
  openCaseId: null,
  chargebackLostAt: null,
  chargebackLostMinor: null,
  user: null,
  shop: null,
  ...extra,
});

beforeEach(() => {
  jest.clearAllMocks();
});

describe("getAdminOrders second line under the payment pill", () => {
  it("says the provider refused the refund on the row that records it, and says nothing on a row with no attempt", async () => {
    const { byId, select } = await run([
      // The row this exists for: the provider answered and refused, so the money never moved.
      // A refusal is only ever the `manual` status - the writer sets the two together.
      order("refused", { refundProviderRefusedAt: new Date("2026-12-05T09:00:00.000Z"), refundStatus: "manual" }),
      // The control the distinction rests on: a refund nobody attempted. Same pill, no line.
      order("no-attempt", {}),
    ]);

    // The column has to be in the query. Without it the fake answers undefined and the line
    // disappears from the refused row, which is exactly the defect: the field was not selected.
    expect(select.refundProviderRefusedAt).toBe(true);
    expect(byId("refused").paymentCaveat).toBe(PROVIDER_REFUSED_REFUND_OPERATOR_LINE);
    expect(byId("no-attempt").paymentCaveat).toBeNull();
  });

  it("keeps the pill and the line agreeing on the refused row", async () => {
    // The line is a second fact, not a second answer: the money did not move, so the word stays
    // "Paid" and the line says the same thing in the operator's words. A fix that added a correct
    // line under a wrong pill would pass a presence-and-absence case and leave the defect.
    const { byId } = await run([
      order("refused", { refundProviderRefusedAt: new Date("2026-12-05T09:00:00.000Z"), refundStatus: "manual" }),
    ]);

    // A refusal is written as `manual`, and the reader answers it with the derived state's own
    // word. What this case holds is that the pill and the line say the same two things - nobody has
    // paid this back yet, and the provider is not going to - rather than the pill claiming "Paid"
    // over a row whose money the provider refused to move. It asserts the agreement, not the word:
    // the word belongs to the copy module and its own case, and pinning it here is what redded when
    // the refused row got a label of its own.
    expect(byId("refused").paymentWord).toBe(refundLabelFor("manual_refused"));
    expect(byId("refused").paymentWord).not.toBe(refundLabelFor("manual"));
    expect(byId("refused").paymentCaveat).toBe(PROVIDER_REFUSED_REFUND_OPERATOR_LINE);
    expect(byId("refused").paymentCaveat).not.toMatch(/refunded|has been sent|is on its way/i);
  });

  it("stops saying it once the refused row has been paid", async () => {
    // The state the first cut missed. The stamp is written by the refusal and nothing in the tree
    // clears it when the row is settled later: the provider-confirm settle and the hand settle
    // both write the settled status and leave the stamp alone. A line chosen from the stamp alone
    // therefore told an operator "the money has not moved" over an order that had been refunded.
    // The line requires the status a refusal leaves behind, so this row carries none - and the
    // word above it is the refund's, so the row reads as refunded rather than as a refusal.
    const { byId } = await run([
      order("refused-then-settled", {
        refundProviderRefusedAt: new Date("2026-12-05T09:00:00.000Z"),
        refundStatus: "refunded",
        refundedMinor: 100000,
        refundSettledMinor: 100000,
      }),
    ]);

    expect(byId("refused-then-settled").paymentWord).toBe("Refund issued");
    expect(byId("refused-then-settled").paymentCaveat).toBeNull();
  });

  it("does not speak for a case whose automatic refund failed without a provider refusal", async () => {
    // `refundStatus: "failed"` is the case's own answer and has its own line on the order's page.
    // This list reads the refusal record, so a failed case with no refusal timestamp carries no
    // line here rather than borrowing a sentence that names a provider answer nobody recorded.
    const { byId } = await run([order("case-failed", { refundStatus: "failed" })]);

    expect(byId("case-failed").paymentWord).toBe("Paid");
    expect(byId("case-failed").paymentCaveat).toBeNull();
  });
});
