// The reinstatement's other half. A case's hand refund is not the session's obligation, so the
// drain cannot carry it and the re-open never sees it: closeLostChargeback releases the
// reservation the decision wrote (it has to - the bank already returned the buyer's money), and
// when the funds come back nothing puts it back, so the case's settle route refuses with
// `not_reserved` for good. These cases are about the re-price that puts it back, and about the
// states it must not touch.
//
// The transaction is the one thing that has to be real for this to mean anything: the
// reservation goes through withRefundedMinor, which is the writer every cap in the tree goes
// through, so the double below answers the reads and applies the increments the way the store
// does. Mocking the writer instead would prove that this file calls a function.
const mockPrisma: { db: any } = { db: null };

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    // The real withRefundedMinor opens this transaction on the module's own client, so the
    // spec's double is what it has to run against.
    $transaction: (fn: any) => fn(mockPrisma.db),
    orders: {
      findUnique: (...args: any[]) => mockPrisma.db.orders.findUnique(...args),
    },
  },
}));

import { repriceCaseRefundForReinstatedLoss } from "../../apps/order-service/src/utils/case-refund-reinstated";

type OrderRow = {
  id: string;
  total?: number;
  refundStatus?: string | null;
  refundedMinor?: number | null;
  refundSettledMinor?: number | null;
  refundSettledBaseMinor?: number | null;
  refundSettledAt?: Date | null;
  chargebackLostAt?: Date | null;
  refundOwedMinor?: number | null;
  refundNote?: string | null;
  refundLastAttemptAt?: Date | null;
};

type CaseRow = {
  id: string;
  orderId: string;
  decidedAt: Date | null;
  decisionAmountMinor?: number | null;
  refundStatus?: string | null;
};

type State = {
  /** The columns a case changes on the row; the rest stay at the defaults below. */
  order?: Partial<OrderRow>;
  caseRow?: CaseRow | null;
  /** How many OTHER cases still hold the order's refund. */
  otherHolding?: number;
};

const makeDb = (state: State = {}) => {
  // The row the writes land on, so a case can assert what the order carries afterwards
  // instead of what a mock was told to answer.
  const order: OrderRow = {
    id: "o1",
    total: 250,
    refundStatus: null,
    refundedMinor: 0,
    refundSettledMinor: 0,
    refundSettledBaseMinor: null,
    refundSettledAt: null,
    chargebackLostAt: null,
    ...(state.order ?? {}),
  };
  const db: any = {
    orders: {
      findUnique: jest.fn(async () => ({ ...order })),
      updateMany: jest.fn(async (args: any) => {
        const data = args?.data ?? {};
        if (data.refundedMinor && typeof data.refundedMinor === "object" && "increment" in data.refundedMinor) {
          order.refundedMinor = Number(order.refundedMinor ?? 0) + Number(data.refundedMinor.increment);
        } else if (typeof data.refundedMinor === "number") {
          order.refundedMinor = data.refundedMinor;
        }
        return { count: 1 };
      }),
      update: jest.fn(async (args: any) => {
        Object.assign(order, args?.data ?? {});
        return { ...order };
      }),
    },
    order_cases: {
      findFirst: jest.fn(async () => state.caseRow ?? null),
      count: jest.fn(async () => state.otherHolding ?? 0),
    },
  };
  return { db, order };
};

const decidedCase = (over: Partial<CaseRow> = {}): CaseRow => ({
  id: "case-1",
  orderId: "o1",
  decidedAt: new Date("2026-12-01T09:00:00Z"),
  decisionAmountMinor: 10000,
  refundStatus: "manual_pending",
  ...over,
});

beforeEach(() => {
  mockPrisma.db = null;
});

describe("re-pricing a case's hand refund a reinstated loss released", () => {
  it("puts the reservation back, priced from the order's own facts", async () => {
    // The shape the close leaves: no refund state, nothing recorded as refunded, no loss
    // (the win cleared it), and a decided case whose hand refund is still waiting.
    const { db, order } = makeDb({ caseRow: decidedCase() });
    mockPrisma.db = db;

    const result = await repriceCaseRefundForReinstatedLoss(db, {
      orderIds: ["o1"],
      disputeId: "dp_1",
    });

    expect(result.repriced).toEqual([{ orderId: "o1", caseId: "case-1", amountMinor: 10000 }]);
    expect(result.skipped).toEqual([]);
    // What the settle route reads: the reservation is on the order again, the obligation is
    // the decision's amount, and the base is the marker as it stands now - not a base copied
    // from before the release, which would price money that moved before the decision as
    // money that moved after it.
    expect(order.refundStatus).toBe("manual_pending");
    expect(order.refundOwedMinor).toBe(10000);
    expect(order.refundedMinor).toBe(10000);
    expect(order.refundSettledBaseMinor).toBe(0);
    expect(order.refundLastAttemptAt).toBeInstanceOf(Date);
    expect(String(order.refundNote ?? "")).toContain("owed again");
  });

  it("reserves the decision's amount, not the remainder, so the settle route will pay it", async () => {
    // The settle route refuses a payout larger than what the order records as reserved
    // (`reserved < amountMinor`), so the reservation has to be the decision - exactly as the
    // decision wrote it - and the remainder is priced from the marker at settle time. 40.00
    // of the 100.00 decision settled before the loss: the reservation is still 100.00, and
    // refundedMinor ends at 40.00 already recorded plus the 100.00 reserved.
    const { db, order } = makeDb({
      caseRow: decidedCase(),
      order: { refundedMinor: 4000, refundSettledMinor: 4000, refundSettledBaseMinor: 0 },
    });
    mockPrisma.db = db;

    const result = await repriceCaseRefundForReinstatedLoss(db, { orderIds: ["o1"], disputeId: "dp_1" });

    expect(result.repriced).toEqual([{ orderId: "o1", caseId: "case-1", amountMinor: 10000 }]);
    expect(order.refundOwedMinor).toBe(10000);
    expect(order.refundedMinor).toBe(14000);
    // The base is re-read now, not carried from before the release: the marker says 40.00 has
    // moved, so a settle prices 100.00 less whatever moves after this point.
    expect(order.refundSettledBaseMinor).toBe(4000);
  });

  it("is idempotent: a redelivery finds the refund state and reserves nothing twice", async () => {
    const { db, order } = makeDb({ caseRow: decidedCase() });
    mockPrisma.db = db;

    await repriceCaseRefundForReinstatedLoss(db, { orderIds: ["o1"], disputeId: "dp_1" });
    const second = await repriceCaseRefundForReinstatedLoss(db, { orderIds: ["o1"], disputeId: "dp_1" });

    expect(second.repriced).toEqual([]);
    expect(second.skipped).toEqual([
      {
        orderId: "o1",
        why: 'the order already carries a refund state ("manual_pending"), so there is no released reservation to put back',
      },
    ]);
    // The cap did not double: this is the assertion the release's own arithmetic depends on.
    expect(order.refundedMinor).toBe(10000);
  });

  it("leaves a row that still records the loss alone", async () => {
    // A reservation put back under a standing loss is a hold over money the bank kept.
    const { db, order } = makeDb({
      caseRow: decidedCase(),
      order: { chargebackLostAt: new Date("2026-12-04T09:00:00Z") },
    });
    mockPrisma.db = db;

    const result = await repriceCaseRefundForReinstatedLoss(db, { orderIds: ["o1"], disputeId: "dp_1" });

    expect(result.repriced).toEqual([]);
    expect(result.skipped[0].why).toContain("still records the chargeback loss");
    expect(order.refundStatus).toBeNull();
    expect(db.orders.update).not.toHaveBeenCalled();
  });

  it("leaves an order with no decided case alone", async () => {
    const { db } = makeDb({ caseRow: null });
    mockPrisma.db = db;

    const result = await repriceCaseRefundForReinstatedLoss(db, { orderIds: ["o1"], disputeId: "dp_1" });

    expect(result.skipped).toEqual([{ orderId: "o1", why: "no case was ever decided on this order" }]);
    expect(db.orders.update).not.toHaveBeenCalled();
  });

  it("leaves a case whose refund is no longer waiting alone", async () => {
    // The close's other arm and the settle route both end a case as manual_settled; re-pricing
    // one of those would reserve money for a payout that is already recorded as made.
    const { db } = makeDb({ caseRow: decidedCase({ refundStatus: "manual_settled" }) });
    mockPrisma.db = db;

    const result = await repriceCaseRefundForReinstatedLoss(db, { orderIds: ["o1"], disputeId: "dp_1" });

    expect(result.skipped).toEqual([
      {
        orderId: "o1",
        why: 'the case\'s refund is "manual_settled", not a hand refund still waiting to be sent',
      },
    ]);
    expect(db.orders.update).not.toHaveBeenCalled();
  });

  it("refuses to reserve on an order a second case still holds", async () => {
    // The rule the close and the settle route both apply: a pooled figure is only
    // attributable while one case holds the order.
    const { db } = makeDb({ caseRow: decidedCase(), otherHolding: 1 });
    mockPrisma.db = db;

    const result = await repriceCaseRefundForReinstatedLoss(db, { orderIds: ["o1"], disputeId: "dp_1" });

    expect(result.skipped[0].why).toContain("cannot be attributed to this one");
    expect(db.orders.update).not.toHaveBeenCalled();
  });

  it("reserves nothing when the decision is already covered by what settled", async () => {
    // caseHandRefundPrice is the one function the settle route prices with: a decision of
    // 100.00 with 100.00 settled since its base owes nothing, and reserving it would put a
    // hold over money that is already back with the buyer.
    const { db } = makeDb({
      caseRow: decidedCase(),
      order: { refundedMinor: 10000, refundSettledMinor: 10000, refundSettledBaseMinor: 0 },
    });
    mockPrisma.db = db;

    const result = await repriceCaseRefundForReinstatedLoss(db, { orderIds: ["o1"], disputeId: "dp_1" });

    expect(result.repriced).toEqual([]);
    expect(result.skipped[0].why).toContain("covered");
    expect(db.orders.update).not.toHaveBeenCalled();
  });

  it("says so about an order that no longer exists, and about a decision that refunded nothing", async () => {
    const { db: missing } = makeDb();
    missing.orders.findUnique.mockResolvedValue(null);
    mockPrisma.db = missing;
    expect(
      (await repriceCaseRefundForReinstatedLoss(missing, { orderIds: ["o9"], disputeId: "dp_1" })).skipped,
    ).toEqual([{ orderId: "o9", why: "the order this decision names no longer exists" }]);

    const { db: nothing } = makeDb({ caseRow: decidedCase({ decisionAmountMinor: 0 }) });
    mockPrisma.db = nothing;
    expect(
      (await repriceCaseRefundForReinstatedLoss(nothing, { orderIds: ["o1"], disputeId: "dp_1" })).skipped,
    ).toEqual([
      { orderId: "o1", why: "the decided case refunded nothing, so there is nothing to reserve" },
    ]);
  });

  it("does nothing at all when the reinstatement names no orders", async () => {
    const { db } = makeDb();
    mockPrisma.db = db;

    const result = await repriceCaseRefundForReinstatedLoss(db, { orderIds: [], disputeId: "dp_1" });

    expect(result).toEqual({ repriced: [], skipped: [] });
    expect(db.orders.findUnique).not.toHaveBeenCalled();
  });
});
