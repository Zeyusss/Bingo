// A lost chargeback never stops being "disputed".
//
// The close records the loss and leaves the flag: clearing it to null would make the
// order shippable again, because the ship guard is `refundStatus != null`, and every
// refund guard names "disputed" exactly, so a cleared order is one they would refund.
// The flag therefore stays up for good, and a reader that counts at-risk money on the
// status alone reports a final recorded loss as money still in play, with nothing that
// will ever reduce it.
//
// Two readers count that money for the seller: the payments summary and the dashboard
// card, whose own note says "at risk in open chargebacks". Both now ask one exported
// predicate, so the two screens cannot answer this question differently.
//
// The trap this file also covers: a row whose loss column was not selected answers
// `undefined`, and `undefined` is not `false`, so every row would read as "no loss
// recorded" and the filter would behave exactly as it did before while looking fixed.
// NET_MONEY_SELECT is asserted to carry both columns for that reason.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: { get: jest.fn(), del: jest.fn(), set: jest.fn() } }));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => {
  const logger = { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() };
  return { createLogger: () => logger };
});
jest.mock("@packages/libs/prisma", () => {
  const state: any = { rows: [] };
  return {
    __esModule: true,
    default: {
      shops: {
        findUnique: jest.fn(async (args: any) =>
          args?.where?.id
            ? { ratings: 4.5 }
            : { id: "shop-1", isDeleted: false, sellers: { isVerified: true, isBlocked: false, isDeleted: false } },
        ),
      },
      products: { count: jest.fn(async () => 3) },
      orders: {
        count: jest.fn(async () => 4),
        // The payments endpoint reads twice: the page (which sorts) and every row the
        // filter matches. Both see the same rows here, which is what it does in life.
        findMany: jest.fn(async (args: any) => (args?.orderBy ? state.page : state.rows)),
        // The shop-scope read: orders keyed two ways. Nothing string-keyed in these fixtures.
        aggregateRaw: jest.fn(async () => []),
      },
      shopAnalytics: { findUnique: jest.fn(async () => ({ totalVisitors: 10 })) },
    },
  };
});

import prisma from "@packages/libs/prisma";
import { NET_MONEY_SELECT } from "@packages/utils/order-status";
import {
  chargebackLossRecorded,
  handPayoutBlockedByDispute,
} from "@packages/utils/reconciliation-chargeback";
import { DISPUTE_RECONCILIATION_REASON } from "@packages/utils/reconciliation-reason";
import { getSellerPayments } from "../../apps/order-service/src/controllers/order";
import { fetchShopStats } from "../../apps/seller-service/src/utils/dashboardData";

const db = prisma as any;

const order = (id: string, total: number, extra: Record<string, unknown>) => ({
  id,
  total,
  paymentMethod: "Credit Card",
  platformFeeMinor: 500,
  platformFeeRecordedAt: new Date("2026-12-01T10:00:00Z"),
  status: "Paid",
  createdAt: new Date("2026-12-01T10:00:00Z"),
  user: { name: "Buyer" },
  ...extra,
});

/** The bank took this one: the close recorded the loss and left the flag up. */
const lost = (id = "o-lost", total = 300) =>
  order(id, total, {
    refundStatus: "disputed",
    refundedMinor: null,
    refundSettledMinor: null,
    refundOwedMinor: 0,
    refundUnattributedAt: null,
    chargebackLostAt: new Date("2026-12-02T09:00:00Z"),
    chargebackLostMinor: total * 100,
  });

/** Still open: the bank may take it and nothing has been recorded. */
const openDispute = (id = "o-open", total = 500) =>
  order(id, total, {
    refundStatus: "disputed",
    refundedMinor: null,
    refundSettledMinor: null,
    refundOwedMinor: 0,
    refundUnattributedAt: null,
    chargebackLostAt: null,
    chargebackLostMinor: null,
  });

/** A row written before the loss columns existed: neither key is there at all. */
const absentLossColumns = (id = "o-old", total = 200) => {
  const row = order(id, total, {
    refundStatus: "disputed",
    refundedMinor: null,
    refundSettledMinor: null,
    refundOwedMinor: 0,
    refundUnattributedAt: null,
  });
  expect("chargebackLostAt" in row).toBe(false);
  return row;
};

const callPayments = async () => {
  const req: any = { seller: { id: "seller-1" }, query: { page: "1", limit: "10" } };
  const res: any = { statusCode: 0, body: undefined };
  res.status = jest.fn((code: number) => {
    res.statusCode = code;
    return res;
  });
  res.json = jest.fn((body: any) => {
    res.body = body;
    return res;
  });
  await getSellerPayments(req, res, jest.fn());
  return res.body.summary;
};

const callDashboard = async () => {
  const stats = await fetchShopStats("seller-1");
  return stats.atRiskTotal;
};

beforeEach(() => {
  jest.clearAllMocks();
  db.orders.findMany.mockImplementation(async (args: any) =>
    args?.orderBy ? db.__state?.page ?? [] : db.__state?.rows ?? [],
  );
});

const withRows = (rows: any[]) => {
  db.__state = { rows, page: rows };
};

describe("a recorded loss is not money still at risk", () => {
  it("leaves the lost chargeback out of the dashboard's at-risk total", async () => {
    withRows([lost()]);
    expect(await callDashboard()).toBe(0);
  });

  it("leaves the lost chargeback out of the payments summary's at-risk total", async () => {
    withRows([lost()]);
    expect((await callPayments()).atRiskTotal).toBe(0);
  });

  it("still counts an open dispute with no loss recorded, on both screens", async () => {
    withRows([openDispute()]);
    expect(await callDashboard()).toBe(500);
    expect((await callPayments()).atRiskTotal).toBe(500);
  });

  it("counts a row whose loss columns are absent, which is the correct default", async () => {
    // This is the case that reds if someone drops the columns from the select: the
    // predicate reads `undefined`, which is not `false`, and would answer "loss
    // recorded" only by accident, so the row would silently stop being at risk.
    withRows([absentLossColumns()]);
    expect(await callDashboard()).toBe(200);
    expect((await callPayments()).atRiskTotal).toBe(200);
  });

  it("counts only the disputes that are still open when both shapes are present", async () => {
    withRows([lost(), openDispute(), absentLossColumns()]);
    expect(await callDashboard()).toBe(700);
    expect((await callPayments()).atRiskTotal).toBe(700);
  });

  it("does not count a status that is not a dispute at all", async () => {
    withRows([order("o-refunded", 400, { refundStatus: "refunded", refundedMinor: 40000 })]);
    expect(await callDashboard()).toBe(0);
    expect((await callPayments()).atRiskTotal).toBe(0);
  });
});

describe("the money select carries the columns the test reads", () => {
  it("selects the loss record, because an unselected column answers undefined", () => {
    expect(NET_MONEY_SELECT).toMatchObject({
      chargebackLostAt: true,
      chargebackLostMinor: true,
    });
  });
});

describe("chargebackLossRecorded", () => {
  it("answers true when the close stamped the loss", () => {
    expect(chargebackLossRecorded({ chargebackLostAt: new Date("2026-12-02T09:00:00Z") })).toBe(true);
    expect(chargebackLossRecorded({ chargebackLostAt: "2026-12-02T09:00:00Z" })).toBe(true);
  });

  it("answers true on the amount alone, which is the other half of the record", () => {
    expect(chargebackLossRecorded({ chargebackLostMinor: 30000 })).toBe(true);
  });

  it("answers false when nothing was recorded, present or absent", () => {
    expect(chargebackLossRecorded({ chargebackLostAt: null, chargebackLostMinor: null })).toBe(false);
    expect(chargebackLossRecorded({})).toBe(false);
    expect(chargebackLossRecorded({ chargebackLostMinor: 0 })).toBe(false);
  });

  it("is still the answer the hand payout guard gives", () => {
    // The guard reads the same fact; a change to the predicate has to move it too.
    const lostBlock: any = handPayoutBlockedByDispute(lost() as any);
    expect(lostBlock.blocked).toBe(true);
    expect(lostBlock.lost).toBe(true);
    expect(lostBlock.message).toMatch(/taken back through a chargeback/);

    const openBlock: any = handPayoutBlockedByDispute({
      needsReconciliationAt: new Date("2026-12-02T09:00:00Z"),
      reconciliationReason: DISPUTE_RECONCILIATION_REASON,
    } as any);
    expect(openBlock.blocked).toBe(true);
    expect(openBlock.lost).toBe(false);
  });
});

// The headline both screens now name as the seller's money. It belongs in this file because
// the subject is the same one: two surfaces answering one question about the same rows, and a
// seller who reads one figure on the dashboard and another on the payments page has no way to
// tell which is theirs.
describe("the earnings headline the two screens share", () => {
  const withLoss = () =>
    withRows([
      order("o1", 500, {
        refundStatus: "disputed",
        chargebackLostAt: new Date("2026-12-02T09:00:00Z"),
        chargebackLostMinor: 10_000,
      }),
    ]);

  it("is the earning less the recorded loss, with both halves of the deduction", async () => {
    withLoss();

    const summary = await callPayments();

    // 500 kept, 5.00 of recorded fee, so 495 earned; 100 recorded as lost, and the row could
    // absorb all of it.
    expect(summary.earningsAfterLossesTotal).toBe(395);
    expect(summary.lossesDeductedTotal).toBe(100);
    expect(summary.lossesExceedingEarningTotal).toBe(0);
    // Revenue keeps its own figure: it is the step between the gross and the headline, and a
    // seller comparing a row to the headline needs to see it.
    expect(summary.totalRevenue).toBe(400);
  });

  it("is the same number on the dashboard as on the payments page", async () => {
    withLoss();

    const summary = await callPayments();
    const stats = await fetchShopStats("seller-1");

    expect(stats.earningsTotal).toBe(summary.earningsAfterLossesTotal);
    expect(stats.lossesDeductedTotal).toBe(summary.lossesDeductedTotal);
  });
});
