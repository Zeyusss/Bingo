// The case read carries the time its decision was made, which is the one field the panel's hand
// refund cannot be priced without.
//
// `caseHandRefundPrice` (packages/utils/order-status.ts) prices a row that kept no settled base
// only when it can say when the money started moving, and it reads that from the case's
// `decidedAt` against the order's last settle stamp. Without the stamp the same row answers
// `unprovable` - "check before you pay" - instead of `owed`, which sends a person to the provider
// to establish something the row already says. The panel passes `row.decidedAt` into that
// function (CaseRefundPanel.tsx), so the field has to survive this read.
//
// No writer produces a decided case without it: the decision write sets `status: "decided"` and
// `decidedAt` in one data object (case-decision.ts), the reopen clears the stamp and the decision
// amount together (cases.ts), and the pairing has held since the table was created (#444). So this
// is a guard, not a fix: the read is a `findFirst` with no projection today, and the case below is
// what reds the day a `select` is added here that drops the column. The fake honours `select`, so
// it reds for the reason the real read would.
jest.mock("@packages/libs/prisma", () => {
  const prisma: any = {
    order_cases: { findFirst: jest.fn(), aggregateRaw: jest.fn() },
    case_events: { findMany: jest.fn() },
    shops: { findUnique: jest.fn() },
    orders: { findUnique: jest.fn() },
    ledger_entries: { findFirst: jest.fn(), findMany: jest.fn(), count: jest.fn(), aggregate: jest.fn() },
  };
  return { __esModule: true, default: prisma };
});
jest.mock("@packages/libs/imagekit/case-photos", () => ({
  isStoredCasePhotoPath: (path: unknown) => typeof path === "string" && path.startsWith("/case_photos/"),
  signedCasePhotoUrl: (path: string) => `https://signed.example${path}?expires=600`,
  uploadCasePhoto: jest.fn(async () => ({ fileId: "file-1", path: "/case_photos/p1.webp" })),
  deleteCasePhoto: jest.fn(async () => true),
}));
jest.mock("../../apps/order-service/src/utils/case-decision", () => ({
  decideCase: jest.fn(),
  settleManualRefund: jest.fn(),
  setFundsFrozen: jest.fn(async () => {}),
}));

import prisma from "@packages/libs/prisma";
import { caseHandRefundPrice } from "@packages/utils/order-status";
import { getCase } from "../../apps/order-service/src/controllers/order/cases";

const db = prisma as any;
const ORDER_ID = "64b7f0f0f0f0f0f0f0f0f0f0";
const CASE_ID = "64c1d2e3f4a5b6c7d8e9f0a1";
const DECIDED_AT = new Date("2026-12-09T06:00:00Z");
const DECISION_MINOR = 30000;

const theCase = {
  id: CASE_ID,
  orderId: ORDER_ID,
  helpRequestId: "64d2e3f4a5b6c7d8e9f0a1b2",
  userId: "buyer-1",
  shopId: "shop-1",
  type: "not_received",
  status: "decided",
  decisionOutcome: "full_refund",
  decisionAmountMinor: DECISION_MINOR,
  refundStatus: "manual_pending",
  decidedAt: DECIDED_AT,
  openedAt: new Date("2026-12-08T10:00:00Z"),
  photos: null,
};

/** Prisma's projection: a row asked for by `select` carries those keys and no others. */
const projected = (row: Record<string, any>, select?: Record<string, any>) => {
  if (!select) return row;
  const out: Record<string, any> = {};
  for (const key of Object.keys(select)) {
    if (select[key]) out[key] = row[key];
  }
  return out;
};

const makeRes = () => {
  const res: any = { statusCode: 0, body: undefined };
  res.status = jest.fn((code: number) => {
    res.statusCode = code;
    return res;
  });
  res.json = jest.fn((body: any) => {
    res.body = body;
    return res;
  });
  return res;
};

const readAsAdmin = async () => {
  const res = makeRes();
  const next = jest.fn();
  await getCase(
    { params: { orderId: ORDER_ID }, user: { id: "admin-1", role: "admin" } } as any,
    res,
    next,
  );
  expect(next).not.toHaveBeenCalled();
  return res.body;
};

beforeEach(() => {
  jest.clearAllMocks();
  db.order_cases.aggregateRaw.mockResolvedValue([{ _id: { $oid: CASE_ID } }]);
  db.order_cases.findFirst.mockImplementation(async (args: any) =>
    projected(theCase, args?.select),
  );
  db.case_events.findMany.mockResolvedValue([]);
  db.shops.findUnique.mockResolvedValue({ id: "shop-1" });
  // The order side of the price: a row that kept no settled base, nothing settled behind it, and
  // a refund that never completed. This is the ordinary hand-payout row.
  db.orders.findUnique.mockResolvedValue({
    status: "Paid",
    refundStatus: null,
    refundSettledMinor: 0,
    refundSettledBaseMinor: null,
    refundSettledAt: null,
    refundOwedMinor: DECISION_MINOR,
  });
  db.ledger_entries.findFirst.mockResolvedValue(null);
  db.ledger_entries.findMany.mockResolvedValue([]);
  db.ledger_entries.count.mockResolvedValue(0);
  db.ledger_entries.aggregate.mockResolvedValue({ _sum: { amountMinor: 0 } });
});

describe("the decision time on the case the panel reads", () => {
  // The assertion is the price, not the field: a case that only asks "is decidedAt truthy" passes
  // through a projection that keeps the key and reads nothing else off it. This one prices the
  // row the way the panel does, from the payload the read answered.
  it("is what lets the hand refund be priced as owed rather than refused", async () => {
    const body = await readAsAdmin();

    // Exact, not truthy: the panel passes this value into the price, so the case says which value
    // travelled rather than that some value did.
    expect(body.case.decidedAt).toEqual(DECIDED_AT);

    const price = caseHandRefundPrice({
      status: body.orderRefundStatus ?? null,
      decisionMinor: body.case.decisionAmountMinor,
      settledMinor: body.refundSettledMinor,
      settledBaseMinor: body.refundSettledBaseMinor,
      settledAt: body.refundSettledAt,
      decidedAt: body.case.decidedAt,
    });

    expect(price).toEqual({ kind: "owed", owedMinor: DECISION_MINOR });
  });

  // The same payload without the stamp, to show the assertion above is the stamp's doing: this is
  // the answer the panel would give if the read dropped the column.
  it("refuses the same row when the stamp is taken off the payload", async () => {
    const body = await readAsAdmin();

    const price = caseHandRefundPrice({
      status: body.orderRefundStatus ?? null,
      decisionMinor: body.case.decisionAmountMinor,
      settledMinor: body.refundSettledMinor,
      settledBaseMinor: body.refundSettledBaseMinor,
      settledAt: body.refundSettledAt,
      decidedAt: null,
    });

    expect(price).toEqual({ kind: "unprovable" });
  });
});

// The order's committed refund figure rides the same read, for the header above the panel.
//
// The admin order page printed its "Refunded:" row from the page's own read of the order, taken once
// at load, and a case decision never refreshes that read: the panel re-reads this endpoint and the
// header did not, so after a partial decision the header said "None recorded on the order" above a
// panel saying the refund was issued. The header now prints the pair this read answers, so the
// committed figure has to survive here - and the fake honours `select`, so this reds the day the
// column is dropped from the projection rather than carried by luck.
describe("the order's committed refund figure on the case the panel reads", () => {
  const withOrder = (orderRow: Record<string, any>) =>
    db.orders.findUnique.mockImplementation(async (args: any) => projected(orderRow, args?.select));

  it("carries the figure the header prints, from the same read as the settled one", async () => {
    withOrder({
      status: "Paid",
      refundStatus: null,
      refundSettledMinor: 2000,
      refundSettledBaseMinor: null,
      refundSettledAt: null,
      refundOwedMinor: 3000,
      refundedMinor: 5000,
    });

    const body = await readAsAdmin();

    // Both halves of the header's row, off one payload: the commitment and what actually moved.
    expect(body.orderRefundedMinor).toBe(5000);
    expect(body.refundSettledMinor).toBe(2000);
  });

  it("answers zero rather than absent when the order records no commitment", async () => {
    withOrder({
      status: "Paid",
      refundStatus: null,
      refundSettledMinor: 0,
      refundSettledBaseMinor: null,
      refundSettledAt: null,
      refundOwedMinor: null,
      refundedMinor: null,
    });

    const body = await readAsAdmin();

    // A key that goes missing lets the screen print a stale prop; zero is the record's own answer.
    expect(body.orderRefundedMinor).toBe(0);
  });

  it("keeps the figure off a copy that is not the admin's", async () => {
    // The order read behind this figure runs only in the admin arm, so a buyer's copy has no figure
    // to give. Answering 0 there would be a claim about an order the read never looked at - "nothing
    // committed" on a row that committed 50.00 - which is why the key is absent rather than zero,
    // the same rule `handPayoutRecorded` follows.
    const res = makeRes();
    const next = jest.fn();
    await getCase(
      { params: { orderId: ORDER_ID }, user: { id: "buyer-1", role: "user" } } as any,
      res,
      next,
    );
    expect(next).not.toHaveBeenCalled();
    expect(res.body).not.toHaveProperty("orderRefundedMinor");
  });
});
