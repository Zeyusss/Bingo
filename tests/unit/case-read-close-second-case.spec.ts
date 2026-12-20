// The close the panel offers on a refunded order, and the second refusal the route has for it.
//
// The settle route closes a case without a payout when the order reads "refunded" - that branch runs
// before it prices anything - but only when the platform wrote a hand payout for the order and no
// other case on it was settled by that transfer. With another case already settled it answers
// `hand_payout_second_case`, and until this read carried the fact the panel went on offering the
// close: `handPayoutBlocked` was the dispute check alone, so the screen promised a click the route
// would refuse (row 2788).
//
// The assertion is the read's own payload, not the panel's rendering: the sentence it answers with is
// the route's, so a screen that prints it says exactly what the refusal would have said.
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
  // The reopen clears the marker its own decision left, so every factory that stubs this module
  // needs the member or the call is `undefined` at runtime and the suite passes for the wrong reason.
  clearDecidedMarker: jest.fn(async () => {}),
  decideCase: jest.fn(),
  settleManualRefund: jest.fn(),
  setFundsFrozen: jest.fn(async () => {}),
}));

import prisma from "@packages/libs/prisma";
import { HAND_PAYOUT_SECOND_CASE_MESSAGE } from "../../apps/order-service/src/utils/case-refusal-messages";
import { getCase } from "../../apps/order-service/src/controllers/order/cases";

const db = prisma as any;
const ORDER_ID = "64b7f0f0f0f0f0f0f0f0f0f0";
const CASE_ID = "64c1d2e3f4a5b6c7d8e9f0a1";
const OTHER_CASE_ID = "64c1d2e3f4a5b6c7d8e9f0a2";

// The row the panel would offer the close on: a decided case still waiting, on an order the provider
// has already refunded. `noFigure` is what makes the close the only exit, and the read does not price
// it - the panel does - so the case's own decision amount is what this fixture carries.
const theCase = {
  id: CASE_ID,
  orderId: ORDER_ID,
  helpRequestId: "64d2e3f4a5b6c7d8e9f0a1b2",
  userId: "buyer-1",
  shopId: "shop-1",
  type: "not_received",
  status: "decided",
  decisionOutcome: "full_refund",
  decisionAmountMinor: 125000,
  refundStatus: "manual_pending",
  decidedAt: new Date("2026-12-09T06:00:00Z"),
  openedAt: new Date("2026-12-08T10:00:00Z"),
  photos: null,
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
  // One aggregateRaw serves both readers: the id lookup (no $sort) and the order's case rows
  // (sorted). Returning the same list for both would make the case count invisible to the read.
  db.order_cases.aggregateRaw.mockImplementation(async (args: any) => {
    const sorted = JSON.stringify(args?.pipeline ?? []).includes('"$sort"');
    return sorted
      ? [
          { _id: { $oid: CASE_ID }, orderId: ORDER_ID, refundStatus: "manual_pending" },
          { _id: { $oid: OTHER_CASE_ID }, orderId: ORDER_ID, refundStatus: "manual_settled" },
        ]
      : [{ _id: { $oid: CASE_ID } }];
  });
  db.order_cases.findFirst.mockResolvedValue(theCase);
  db.case_events.findMany.mockResolvedValue([]);
  db.shops.findUnique.mockResolvedValue({ id: "shop-1" });
  // The order the close would run on: refunded, so the route's refunded branch is the one that
  // decides, and a hand payout recorded on it.
  db.orders.findUnique.mockResolvedValue({
    status: "Paid",
    refundStatus: "refunded",
    refundSettledMinor: 125000,
    refundSettledBaseMinor: 0,
    refundSettledAt: new Date("2026-12-10T09:00:00Z"),
    refundOwedMinor: null,
  });
  db.ledger_entries.findFirst.mockResolvedValue({ id: "ledger-1" });
  db.ledger_entries.findMany.mockResolvedValue([]);
  db.ledger_entries.count.mockResolvedValue(0);
  db.ledger_entries.aggregate.mockResolvedValue({ _sum: { amountMinor: 0 } });
});

describe("the case read, on a refunded order with a hand payout on it", () => {
  it("withholds the close when another case on the order was settled by that payout", async () => {
    const body = await readAsAdmin();

    expect(body.handPayoutBlocked).toBe(HAND_PAYOUT_SECOND_CASE_MESSAGE);
    // The payout is matched to the order, not to a case: that is the fact the route reads and the
    // reason it cannot say which case the transfer settled.
    const payoutRead = db.ledger_entries.findFirst.mock.calls.find(
      (call: any[]) => call[0]?.where?.entryType === "cod_settlement",
    );
    expect(payoutRead?.[0]?.where).toEqual({
      orderId: ORDER_ID,
      account: "platform",
      entryType: "cod_settlement",
      direction: "debit",
    });
  });

  it("offers the close when the order carries no hand payout at all", async () => {
    db.ledger_entries.findFirst.mockResolvedValue(null);

    const body = await readAsAdmin();

    expect(body.handPayoutBlocked).toBeNull();
  });

  it("offers the close when the payout on the order settled this case and no other", async () => {
    db.order_cases.aggregateRaw.mockImplementation(async (args: any) => {
      const sorted = JSON.stringify(args?.pipeline ?? []).includes('"$sort"');
      return sorted
        ? [{ _id: { $oid: CASE_ID }, orderId: ORDER_ID, refundStatus: "manual_pending" }]
        : [{ _id: { $oid: CASE_ID } }];
    });

    const body = await readAsAdmin();

    expect(body.handPayoutBlocked).toBeNull();
  });

  // The predicate has two clauses and this is the second one: another case on the order is not
  // enough, it has to have been settled by the payout. Without this case, replacing the status
  // clause with nothing leaves every case here green - the fixture above removes the other case
  // entirely, so it cannot see the clause that decides what state that case is in.
  it("offers the close when another case on the order is open, not settled", async () => {
    db.order_cases.aggregateRaw.mockImplementation(async (args: any) => {
      const sorted = JSON.stringify(args?.pipeline ?? []).includes('"$sort"');
      return sorted
        ? [
            { _id: { $oid: CASE_ID }, orderId: ORDER_ID, refundStatus: "manual_pending" },
            { _id: { $oid: OTHER_CASE_ID }, orderId: ORDER_ID, refundStatus: "manual_pending" },
          ]
        : [{ _id: { $oid: CASE_ID } }];
    });

    const body = await readAsAdmin();

    expect(body.handPayoutBlocked).toBeNull();
  });

  // The refusal is the route's own sentence, and the panel prints it because it is that string.
  it("answers with the sentence the route would refuse with", async () => {
    const body = await readAsAdmin();

    expect(body.handPayoutBlocked).toBe(
      "This order already has a case settled with a hand payout, and this check matches that payout to the order rather than to the case it settled. Closing this one as already paid would record one transfer against two cases. Nothing was written: read the other case on this order before paying anything.",
    );
  });
});
