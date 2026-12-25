// The hand-payout flag on the admin's case read, which is the fact the panel uses to decide whether it
// may claim a hand payout at all.
//
// `order_cases.refundStatus` cannot answer it: three writers set `manual_settled` and two of them pay
// nobody - the lost-chargeback close and the provider-paid close - and the read strips
// `refundCloseReason` before it answers, so the panel cannot tell the closes apart from the row. The
// one fact that separates them is the `cod_settlement` debit the settle route writes in the same
// transaction that settles the case (case-decision.ts), and this read asks the ledger for it.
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

const theCase = {
  id: CASE_ID,
  orderId: ORDER_ID,
  helpRequestId: "64d2e3f4a5b6c7d8e9f0a1b2",
  userId: "buyer-1",
  shopId: "shop-1",
  type: "not_received",
  status: "decided",
  refundStatus: "manual_settled",
  decidedAt: new Date("2026-12-09T06:00:00Z"),
  openedAt: new Date("2026-12-10T10:00:00Z"),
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

const readAs = async (req: any) => {
  const res = makeRes();
  const next = jest.fn();
  await getCase({ params: { orderId: ORDER_ID }, ...req } as any, res, next);
  expect(next).not.toHaveBeenCalled();
  return res.body;
};

const readAsAdmin = () => readAs({ user: { id: "admin-1", role: "admin" } });
const readAsBuyer = () => readAs({ user: { id: "buyer-1" } });
const readAsSeller = () => readAs({ user: { id: "someone-else" }, seller: { id: "seller-9" } });

beforeEach(() => {
  jest.clearAllMocks();
  db.order_cases.aggregateRaw.mockResolvedValue([{ _id: { $oid: CASE_ID } }]);
  db.order_cases.findFirst.mockResolvedValue(theCase);
  db.case_events.findMany.mockResolvedValue([]);
  db.shops.findUnique.mockResolvedValue({ id: "shop-1" });
  db.orders.findUnique.mockResolvedValue({ refundStatus: null, refundSettledMinor: 125000 });
  db.ledger_entries.findFirst.mockResolvedValue(null);
  db.ledger_entries.findMany.mockResolvedValue([]);
  db.ledger_entries.count.mockResolvedValue(0);
  db.ledger_entries.aggregate.mockResolvedValue({ _sum: { amountMinor: 0 }, _count: { _all: 0 } });
});

describe("the hand-payout flag on the case read", () => {
  it("is true when the settle route's own debit exists for this case", async () => {
    db.ledger_entries.aggregate.mockResolvedValue({ _sum: { amountMinor: 30000 }, _count: { _all: 1 } });

    const body = await readAsAdmin();

    expect(body.handPayoutRecorded).toBe(true);
    // Scoped to this case, this entry type and the debit side. A widened question - any ledger row
    // on the case, or either direction - would answer true for a credit the seller's wallet wrote.
    expect(db.ledger_entries.aggregate).toHaveBeenCalledWith({
      where: { caseId: CASE_ID, entryType: "cod_settlement", direction: "debit" },
      _sum: { amountMinor: true },
      _count: { _all: true },
    });
    // One read, not two: the figure and the word come out of the same aggregate, so they cannot
    // answer two different questions about the same money.
    expect(db.ledger_entries.aggregate).toHaveBeenCalledTimes(1);
  });

  it("is false when the case settled with no such debit, which is both no-payout closes", async () => {
    const body = await readAsAdmin();

    expect(body.handPayoutRecorded).toBe(false);
    expect(db.ledger_entries.aggregate).toHaveBeenCalled();
  });

  // The reference the payout was recorded with, off the same row this flag counts. Without it the
  // panel could say "paid by hand" and print a figure with nothing to check the figure against: the
  // reference is the only thing tying the ledger row to a bank statement.
  it("carries the reference the same ledger row was recorded with", async () => {
    db.ledger_entries.findFirst.mockResolvedValue({ id: "ledger-1", reference: "TRX-9001" });
    db.ledger_entries.aggregate.mockResolvedValue({ _sum: { amountMinor: 30000 }, _count: { _all: 1 } });

    const body = await readAsAdmin();

    expect(body.handPayoutReference).toBe("TRX-9001");
    // The same where clause as the flag, and only the reference selected: a reader that asked the
    // ledger a different question could print a reference belonging to another row.
    expect(db.ledger_entries.findFirst).toHaveBeenCalledWith({
      where: { caseId: CASE_ID, entryType: "cod_settlement", direction: "debit" },
      select: { reference: true },
    });
  });

  it("answers null when the payout's row carries no reference, which is a payout older than the refusal", async () => {
    // The settle route refuses a payout of money with no reference today, so this row predates that
    // refusal. Null is the ledger's answer and it has to travel as one: an absent reference on a cash
    // refund is a fact the person reconciling the transfer needs, not a key to leave off.
    db.ledger_entries.findFirst.mockResolvedValue({ id: "ledger-1", reference: null });
    db.ledger_entries.aggregate.mockResolvedValue({ _sum: { amountMinor: 30000 }, _count: { _all: 1 } });

    const body = await readAsAdmin();

    expect(body.handPayoutRecorded).toBe(true);
    expect(body.handPayoutReference).toBeNull();
  });

  // The buyer's two screens print a sentence naming who paid, so the buyer's copy needs the same
  // fact: it is the buyer's own money. Without this the buyer's payload carried `false`
  // unconditionally, which read as "the ledger was asked and found nothing" on every case.
  it("answers the buyer's own copy too, because their sentence names a payer as well", async () => {
    db.ledger_entries.aggregate.mockResolvedValue({ _sum: { amountMinor: 30000 }, _count: { _all: 1 } });

    const body = await readAsBuyer();

    expect(body.handPayoutRecorded).toBe(true);
    // The answer, and not the figure: the figure is the admin panel's, and no buyer screen reads it.
    expect(body).not.toHaveProperty("handPayoutRecordedMinor");
    expect(db.ledger_entries.aggregate).toHaveBeenCalledWith({
      where: { caseId: CASE_ID, entryType: "cod_settlement", direction: "debit" },
      _sum: { amountMinor: true },
      _count: { _all: true },
    });
  });

  // The seller's list is silent about a hand payout on purpose - a seller is not owed an explanation
  // for how the buyer's money travels - so the field does not go on their copy at all. A field no
  // seller surface reads is a field that drifts.
  it("leaves the seller's copy without the field, and without its reference", async () => {
    db.shops.findUnique.mockResolvedValue({ id: "shop-1", sellerId: "seller-9" });
    db.ledger_entries.aggregate.mockResolvedValue({ _sum: { amountMinor: 30000 }, _count: { _all: 1 } });

    const body = await readAsSeller();

    expect(body).not.toHaveProperty("handPayoutRecorded");
    expect(body).not.toHaveProperty("handPayoutRecordedMinor");
    // Admin only, like the flag: the reference is a fact about the platform's own transfer, and the
    // seller's list is silent about a hand payout on purpose.
    expect(body).not.toHaveProperty("handPayoutReference");
  });

  // The figure beside the word, from the same aggregate. The panel's sentence names what a person paid
  // only when this answered, and it must be the ledger's own sum rather than anything the screen can
  // derive: `settledSinceDecisionMinor` is every settlement since the decision, from any source.
  it("carries what the ledger records a person paid, in minor units", async () => {
    db.ledger_entries.aggregate.mockResolvedValue({ _sum: { amountMinor: 30000 }, _count: { _all: 1 } });

    const body = await readAsAdmin();

    expect(body.handPayoutRecorded).toBe(true);
    expect(body.handPayoutRecordedMinor).toBe(30000);
  });

  it("carries no figure when the ledger has no payout row for this case", async () => {
    const body = await readAsAdmin();

    expect(body.handPayoutRecorded).toBe(false);
    // Zero is an answer the read did make - it asked and there is no row - so the figure travels as 0
    // rather than being left off. The absence rule is for a read that did not answer.
    expect(body.handPayoutRecordedMinor).toBe(0);
  });

  // A lookup that fails is not an answer of "no hand payout": the buyer's sentences name no payer
  // unless the answer is `true`, so the key is left off rather than sent as false.
  it("leaves the key off the buyer's copy when the lookup does not answer", async () => {
    db.ledger_entries.aggregate.mockImplementation(async (args: any) => {
      if (args?.where?.caseId === CASE_ID) throw new Error("the ledger is down");
      return { _sum: { amountMinor: 0 }, _count: { _all: 0 } };
    });

    const body = await readAsBuyer();

    expect(body).not.toHaveProperty("handPayoutRecorded");
    // And the figure is absent with it, as it is on every buyer copy - the buyer's screens name a
    // payer, and none of them names a figure.
    expect(body).not.toHaveProperty("handPayoutRecordedMinor");
  });
});
