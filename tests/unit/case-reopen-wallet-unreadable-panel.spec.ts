// The reopen refusal sentence (#1870) had no screen in any static state.
//
// GET /order/api/cases/:orderId paints the admin's reopen control from the same function the POST
// refuses with: `reopenRefusalOf`. That function contains the balance reads themselves - the shop
// ledger, the held figure, the reserved refund figure - so when one of those figures cannot be read
// the GET threw before the panel existed, and the operator got the generic "this order's case could
// not be read" notice instead of the sentence that says why. The only way to see the copy was to
// catch a race between the panel read and the click.
//
// The fix is a catch for `WalletFiguresUnreadable` alone at the panel's call, rendering the panel
// with the guard's own sentence - the same sentence the POST answers with, because it is the same
// error. Every other failure still fails the whole read, which is what the notice is for.
//
// Unit-level, and honestly so: the live stack could not build this state. A stored value of the
// wrong type is refused earlier as RECORD_UNREADABLE at deserialization, so the condition that
// reaches the guard is narrower - a value that deserializes as a number and is not finite. That is
// what this case hands the ledger read.
jest.mock("@packages/libs/prisma", () => {
  const prisma: any = {
    order_cases: { findFirst: jest.fn(), aggregateRaw: jest.fn() },
    case_events: { findMany: jest.fn(async () => []) },
    shops: { findUnique: jest.fn(async () => null) },
    // The reserved-refund hold reads the shop's order ids through the raw pipeline first (both id
    // types) and then the orders by id. A double with only findMany answers no ids, the hold reads
    // zero, and the guard this case is about never fires - the panel fails the read instead of
    // painting the guard's sentence.
    orders: {
      findUnique: jest.fn(async () => null),
      findMany: jest.fn(async () => []),
      aggregateRaw: jest.fn(async () => []),
    },
    ledger_entries: {
      findMany: jest.fn(async () => []),
      findFirst: jest.fn(async () => null),
      // The shop's ledger is read through one raw pipeline now: both id forms on the shop, because a
      // typed filter on an `@db.ObjectId` column cannot ask for the plain string it also holds. A
      // double without this member throws inside the route, and the panel paints an error instead of
      // the guard's sentence.
      aggregateRaw: jest.fn(async () => []),
      // The case read's hand-payout answer is one aggregate over this table now, so a double without
      // it throws inside the route and the panel paints an error instead of its own sentence.
      aggregate: jest.fn(async () => ({ _sum: { amountMinor: 0 }, _count: { _all: 0 } })),
    },
    withdrawal_requests: { findMany: jest.fn(async () => []), aggregateRaw: jest.fn(async () => []) },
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
import { getCase } from "../../apps/order-service/src/controllers/order/cases";

const db = prisma as any;
const ORDER_ID = "64b7f0f0f0f0f0f0f0f0f0f0";
const CASE_ID = "64c1d2e3f4a5b6c7d8e9f0a1";

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const read = async () => {
  const res = makeRes();
  const next = jest.fn();
  await getCase({ params: { orderId: ORDER_ID }, user: { id: "admin-1", role: "admin" } } as any, res, next);
  return { res, next, body: res.json.mock.calls[0]?.[0] };
};

beforeEach(() => {
  jest.clearAllMocks();
  db.order_cases.aggregateRaw.mockResolvedValue([{ _id: { $oid: CASE_ID } }]);
  // A decided case, which is the only kind the reopen control is painted for.
  db.order_cases.findFirst.mockResolvedValue({
    id: CASE_ID,
    orderId: ORDER_ID,
    userId: "buyer-1",
    shopId: "shop-1",
    type: "not_received",
    status: "decided",
    openedAt: new Date("2026-12-10T10:00:00Z"),
    decidedAt: new Date("2026-12-11T10:00:00Z"),
    refundStatus: "manual_pending",
    refundedMinor: 0,
    refundSettledMinor: 0,
    photos: null,
  });
  // The reopen guard asks this same collection for a case stamped with an unrecorded payout
  // (row 2337). These cases are about the wallet arm, so that question answers none and every
  // other read keeps the row above.
  const caseReadImpl = db.order_cases.findFirst.getMockImplementation();
  db.order_cases.findFirst.mockImplementation(async (args: any) =>
    args?.where?.handPayoutOverdueAt ? null : caseReadImpl?.(args),
  );
  db.orders.findUnique.mockResolvedValue({ id: ORDER_ID, shopId: "shop-1", userId: "buyer-1", status: "Paid" });
  db.case_events.findMany.mockResolvedValue([]);
  db.withdrawal_requests.findMany.mockResolvedValue([]);
  db.ledger_entries.findMany.mockResolvedValue([]);
});

describe("the reopen control when a wallet figure cannot be read", () => {
  it("paints the panel with the guard's own sentence instead of failing the read", async () => {
    // A figure that deserializes as a number and is not finite: the one shape that reaches
    // WalletFiguresUnreadable rather than the deserialization guard. Handed to the raw read in the
    // shape the driver returns, because that is the read the wallet makes: `_id` as an `$oid` and
    // the dates as `$date`, with the amount already decoded to a number and not finite.
    db.ledger_entries.aggregateRaw.mockResolvedValue([
      {
        _id: { $oid: "64d1f0f0f0f0f0f0f0f0f0f0" },
        account: "seller",
        entryType: "sale_earning",
        orderId: { $oid: ORDER_ID },
        shopId: { $oid: "64e1f0f0f0f0f0f0f0f0f0f0" },
        amountMinor: Number.NaN,
        direction: "credit",
        availableAt: { $date: "2026-12-10T09:00:00.000Z" },
        createdAt: { $date: "2026-12-10T09:00:00.000Z" },
      },
    ]);

    const { res, next, body } = await read();

    // The read answered: the operator gets the panel, not the "could not be read" notice.
    expect(res.status).toHaveBeenCalledWith(200);
    expect(next).not.toHaveBeenCalled();
    expect(body?.case?.id).toBe(CASE_ID);
    // And the control says why, in the guard's own words - the same sentence the POST would answer.
    expect(body?.reopen?.available).toBe(false);
    expect(body?.reopen?.refusal?.code).toBe("WALLET_FIGURES_UNREADABLE");
    expect(String(body?.reopen?.refusal?.message ?? "")).toContain("could not be read");
    expect(String(body?.reopen?.refusal?.message ?? "")).toContain("contact support");
  });

  // The catch is one class wide, and the case above cannot say so: a plain Error carries no code, so
  // it would still be rethrown by a catch that had grown to swallow a second coded error as well.
  // This is the case that separates one class from two - an error carrying a different code has to
  // fail the read, or the next person widening the catch turns a failed read into a painted panel and
  // nothing notices.
  it("still fails the read on a differently coded error, so the catch stays one class wide", async () => {
    const coded: any = new Error("the ledger row could not be read");
    coded.code = "RECORD_UNREADABLE";
    db.ledger_entries.aggregateRaw.mockRejectedValue(coded);

    const { res, next } = await read();

    expect(next).toHaveBeenCalledTimes(1);
    expect(next.mock.calls[0][0]?.code).toBe("RECORD_UNREADABLE");
    expect(res.status).not.toHaveBeenCalledWith(200);
  });

  it("still fails the whole read on an error that is not the guard", async () => {
    // The catch is for one error, not for the read. A ledger that cannot be reached is still a case
    // that cannot be read, and the notice is the right answer there.
    db.ledger_entries.aggregateRaw.mockRejectedValue(new Error("ledger unavailable"));

    const { res, next } = await read();

    expect(next).toHaveBeenCalledTimes(1);
    expect(String(next.mock.calls[0][0]?.message ?? "")).toContain("ledger unavailable");
    expect(res.status).not.toHaveBeenCalledWith(200);
  });
});
