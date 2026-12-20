// The case read carries the memo a hand refund left on the ORDER, in the three states the screen
// needs to tell apart.
//
// The memo is the only record of what the payment provider answered at the moment a person handed
// money over on a refund nothing could read. It is written on the order's own ledger row
// (`settleManualOrderRefund`, the `unverifiedAcknowledged` arm), which carries the order and no case -
// so it cannot answer "was this case's payer claim paid", and the panel prints it as its own line.
// Until this read nothing selected the column at all: the record existed for whoever could query the
// database.
//
// Three states, and the third is the reason this case exists. `none` is the ordinary hand settle,
// which writes no memo; `read_failed` is the ledger read throwing, and a read that rendered that as
// `none` would print a clean ordinary row over a question nobody answered.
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
import { getCase } from "../../apps/order-service/src/controllers/order/cases";

const db = prisma as any;
const ORDER_ID = "64b7f0f0f0f0f0f0f0f0f0f0";
const CASE_ID = "64c1d2e3f4a5b6c7d8e9f0a1";
const THE_MEMO =
  "Hand refund on a refund the provider could not be read for: the provider was read at settle time and reported no refund on this order.";

const theCase = {
  id: CASE_ID,
  orderId: ORDER_ID,
  userId: "buyer-1",
  shopId: "shop-1",
  type: "not_received",
  status: "decided",
  decisionOutcome: "full_refund",
  decisionAmountMinor: 30_000,
  refundStatus: "refunded",
  decidedAt: new Date("2026-12-09T06:00:00Z"),
  openedAt: new Date("2026-12-08T10:00:00Z"),
};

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

/**
 * The ledger read, answered by the projection it was asked for: the case's own payout row is asked
 * for its id, the order's memo row for its memo. One fake, two questions, so a case can make the
 * memo read fail without also failing the payout read.
 */
const ledgerAnswers = (memoRow: (() => Promise<any>) | null) => {
  db.ledger_entries.findFirst.mockImplementation(async (args: any) => {
    if (args?.select?.memo) return memoRow ? memoRow() : null;
    return null;
  });
};

beforeEach(() => {
  jest.clearAllMocks();
  db.order_cases.aggregateRaw.mockResolvedValue([{ _id: { $oid: CASE_ID } }]);
  db.order_cases.findFirst.mockImplementation(async (args: any) => projected(theCase, args?.select));
  db.case_events.findMany.mockResolvedValue([]);
  db.shops.findUnique.mockResolvedValue({ id: "shop-1" });
  db.orders.findUnique.mockResolvedValue({
    status: "Paid",
    refundStatus: "refunded",
    refundSettledMinor: 30_000,
    refundSettledBaseMinor: 30_000,
    refundSettledAt: new Date("2026-12-09T07:00:00Z"),
    refundOwedMinor: null,
  });
  db.ledger_entries.findMany.mockResolvedValue([]);
  db.ledger_entries.count.mockResolvedValue(0);
  db.ledger_entries.aggregate.mockResolvedValue({ _sum: { amountMinor: 0 } });
  ledgerAnswers(null);
});

describe("the order's hand-refund memo on the case read", () => {
  it("carries the memo the settle wrote, as a fact about the order", async () => {
    ledgerAnswers(async () => ({ memo: THE_MEMO }));

    const body = await readAsAdmin();

    expect(body.handPayoutMemo).toEqual({ state: "recorded", memo: THE_MEMO });
  });

  it("says none when the order's hand refund left no memo, which is the ordinary settle", async () => {
    // The row exists and carries no memo: an ordinary hand payout. The screen prints nothing, and
    // this is the answer that must never be turned into a sentence about a missing record.
    ledgerAnswers(async () => ({ memo: null }));

    const body = await readAsAdmin();

    expect(body.handPayoutMemo).toEqual({ state: "none" });
  });

  it("says the read failed rather than reporting no memo when the ledger throws", async () => {
    ledgerAnswers(async () => {
      throw new Error("ledger unavailable");
    });

    const body = await readAsAdmin();

    // Not `none`: a failed read is not an absence, and a screen that printed the ordinary row over
    // it would be claiming something nobody asked the database.
    expect(body.handPayoutMemo).toEqual({ state: "read_failed" });
    // And the read still answers: the case's own facts are not lost because one ledger question
    // could not be asked.
    expect(body.case.id).toBe(CASE_ID);
  });
});
