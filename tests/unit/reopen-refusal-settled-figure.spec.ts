// The reopen refusal is priced from money that moved, not from the cap the order records.
//
// reopenRefusalOf used to price from refundedMinor less this case's own decision amount.
// refundedMinor carries reservations as well as refunds, so that arithmetic refused on
// money that never left and, worse, subtracted the whole decision amount even when part
// of it had already been paid by hand: a case holding 80.00 with 30.00 settled found
// nothing outside the case, let the reopen through, and the reopen then released the
// 80.00 so the next decision could pay again over the 30.00 that had moved.
//
// One case per shape below. Each is discriminated by a mutation in the commit body.
jest.mock("@packages/libs/prisma", () => {
  const client: any = {};
  return { __esModule: true, default: client, prisma: client };
});

import { prismaDouble } from "../helpers/prisma-double";

/**
 * The row store the route and the refusal both read.
 *
 * This file used to hand every model a bare `jest.fn()` and let each case say what it
 * returned, so every answer in it was the answer the case had already written down, and the
 * call-count assertions were reading the stub's own history rather than anything the code
 * did. Here the rows are seeded and the queries answer from them: a `where` the code gets
 * wrong matches nothing, a write whose guard is stale changes nothing, and the journal says
 * which client each call arrived on.
 */
const SCHEMA = {
  orders: [
    "id", "shopId", "userId", "user", "items", "shop", "total", "status", "deliveryStatus",
    "paymentMethod", "sessionId", "paymentIntentId", "refundStatus", "refundedMinor",
    "refundSettledMinor", "refundSettledAt", "refundSettledBaseMinor", "refundOwedMinor",
    "refundNotifiedAt", "refundNote", "refundUnattributedAt", "refundAttempts",
    "refundLastAttemptAt", "fundsFrozenAt", "fundsHeldBy", "openCaseId", "releasedMinor",
    "releaseNumber", "releaseRefusedAt", "releaseRefusedReason", "releaseRefusedCaseId",
    "platformFeeMinor", "platformFeeRecordedAt", "chargebackLostMinor", "chargebackLostAt",
    "needsReconciliationAt", "reconciliationClearedAt", "sweepAttemptedAt", "paidIntentSeenAt",
    "createdAt", "updatedAt", "isDeleted", "deletedAt",
  ],
  order_cases: [
    "id", "orderId", "helpRequestId", "userId", "shopId", "status", "ownerAdminId", "type",
    "openedAt", "decidedAt", "decidedBy", "decisionOutcome", "decisionAmountMinor",
    "decisionLines", "reasonCode", "refundStatus", "refundKey", "refundProvider",
    "refundReference", "refundError", "reopenedAt", "reopenedBy", "fundsFrozenAt",
    "fundsReleasedAt", "adminRequestAt", "adminRequestDueAt", "autoDecidedAt", "escalatedAt",
    "escalatedReason", "sweepAttemptedAt", "sweepAttempts", "sweepGaveUpAt",
    "sellerAnsweredAt", "sellerMessagedAt", "updatedAt",
  ],
  case_events: [
    "id", "caseId", "at", "actorType", "actorId", "kind", "fromStatus", "toStatus",
    "amountMinor", "reasonCode", "note", "metadata",
  ],
  withdrawal_requests: [
    "id", "shopId", "sellerId", "amountMinor", "currency", "methodId", "methodType",
    "methodIdentifierHash", "methodMasked", "status", "settlementExpectation", "settledMinor",
    "settledAt", "requestedAt", "decidedAt", "decidedBy", "decisionNote", "payoutReference",
    "payoutAt", "cancelledAt", "customerBearsFees", "idempotencyKey", "payRefusedAt",
    "payRefusedAvailableMinor", "payRefusedSettledMinor", "updatedAt",
  ],
  shops: ["id", "name", "slug", "sellerId", "isDeleted", "createdAt", "updatedAt"],
  users: ["id", "name", "email", "role", "isDeleted", "isBlocked", "createdAt", "updatedAt"],
  ledger_entries: [
    "id", "orderId", "caseId", "shopId", "account", "entryType", "amountMinor", "currency",
    "direction", "reference", "availableAt", "memo", "idempotencyKey", "createdAt",
  ],
  notifications: ["id", "creatorId", "receiverId", "redirect_link", "title", "message", "status", "createdAt", "updatedAt"],
  help_requests: ["id", "orderId", "userId", "shopId", "type", "message", "createdAt", "caseOpenedAt", "caseUnlockedAt"],
};

let double: ReturnType<typeof prismaDouble>;
/** Every store a case has seeded, so the tail can read all their journals. */
const doubles: ReturnType<typeof prismaDouble>[] = [];

/** Seed the tables a case needs and hand the client to the module under test. */
const seeded = (rows: Record<string, any[]>) => {
  double = prismaDouble(SCHEMA, rows);
  doubles.push(double);
  for (const key of Object.keys(prisma as any)) delete (prisma as any)[key];
  Object.assign(prisma as any, double.client);
  return double;
};

jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
  ...jest.requireActual("../../apps/order-service/src/utils/seller-ledger-write"),
  readShopLedger: jest.fn(async () => []),
  heldMinorForShop: jest.fn(async () => 0),
  reservedRefundHoldMinorForShop: jest.fn(async () => 0),
  syncSellerLedgerQuietly: jest.fn(async () => {}),
  syncSellerLedgerInTransaction: jest.fn(async () => {}),
}));

jest.mock("../../apps/order-service/src/utils/case-decision", () => ({
  decideCase: jest.fn(),
  settleManualRefund: jest.fn(),
  setFundsFrozen: jest.fn(async () => {}),
}));

const prisma = require("@packages/libs/prisma").default;
const ledgerWrite = require("../../apps/order-service/src/utils/seller-ledger-write");
const {
  reopenRefusalOf,
  reopenCase,
} = require("../../apps/order-service/src/controllers/order/cases");

const NOW = new Date("2026-12-09T12:00:00Z");

// Call counts are part of what these cases assert, so nothing carries over between them.
beforeEach(() => jest.clearAllMocks());

const caseRow = (over: Record<string, any> = {}) => ({
  id: "case-1",
  orderId: "order-1",
  userId: "buyer-1",
  shopId: "shop-1",
  status: "decided",
  decidedAt: new Date("2026-12-02T00:00:00Z"),
  refundStatus: "manual_pending",
  decisionAmountMinor: 8000,
  ...over,
});

const orderRow = (over: Record<string, any> = {}) => ({
  id: "order-1",
  userId: "buyer-1",
  shopId: "shop-1",
  total: 200,
  status: "Paid",
  refundStatus: "manual_pending",
  refundedMinor: 8000,
  refundSettledMinor: 0,
  refundSettledBaseMinor: 0,
  ...over,
});

// The wallet's own side of the refusal, held constant and out of the way: an earning row
// for the order that the shop still holds, so neither the unknown-earning nor the
// seller-debt refusal answers instead of the money-out question under test.
const earning = {
  orderId: "order-1",
  entryType: "sale_earning",
  direction: "credit",
  amountMinor: 200_00,
  availableAt: new Date("2026-12-01T00:00:00Z"),
};

const refusalFor = async (order: Record<string, any>, orderCase: Record<string, any>) => {
  ledgerWrite.readShopLedger.mockResolvedValue([earning]);
  seeded({ orders: [{ ...order }], order_cases: [{ ...orderCase }], withdrawal_requests: [] });
  return reopenRefusalOf(double.client, orderCase, NOW);
};

describe("the reopen refusal is priced from money that moved", () => {
  it("shape 1: a reservation with nothing settled does not refuse", async () => {
    // The shape the removed subtraction existed for. Nothing lets it through by accident:
    // the settled figure is 0 and the status is manual_pending, so neither arm of the
    // refusal fires, and it is the settled figure alone that answers here.
    const refusal = await refusalFor(
      orderRow({ refundedMinor: 8000, refundSettledMinor: 0 }),
      caseRow({ decisionAmountMinor: 8000 }),
    );
    expect(refusal).toBeNull();
  });

  it("shape 1b: a decision larger than anything settled still does not refuse", async () => {
    // The case holds more than the order records as settled, which is the ordinary state
    // of a fresh hand decision. Nothing has moved, so there is nothing to reverse.
    const refusal = await refusalFor(
      orderRow({ refundedMinor: 50000, refundSettledMinor: 0 }),
      caseRow({ decisionAmountMinor: 50000 }),
    );
    expect(refusal).toBeNull();
  });

  it("shape 2: money settled inside the case's own reservation refuses", async () => {
    // 80.00 held, 30.00 of it already paid by hand. This is the case the change is for:
    // the old arithmetic subtracted the whole 80.00 and found nothing outside the case.
    const refusal = await refusalFor(
      orderRow({ refundedMinor: 8000, refundSettledMinor: 3000 }),
      caseRow({ decisionAmountMinor: 8000 }),
    );
    expect(refusal?.code).toBe("CASE_MONEY_OUT");
  });

  it("shape 3: another case's live reservation with nothing settled does not refuse", async () => {
    // 30.00 held by this case and 20.00 by another, and nothing has moved. The old
    // arithmetic found the other case's 20.00 "refunded outside this case" and refused.
    const refusal = await refusalFor(
      orderRow({ refundedMinor: 50000, refundSettledMinor: 0 }),
      caseRow({ decisionAmountMinor: 30000 }),
    );
    expect(refusal).toBeNull();
  });

  it("shape 4: a row with no settled-base marker and a partial settled refuses", async () => {
    // A row written before the base column existed. The refusal asks only whether money
    // moved, so the missing marker does not matter here, and no figure is asserted:
    // the number in the detail is internal and the admin's sentence carries none.
    const refusal = await refusalFor(
      orderRow({
        refundedMinor: 20000,
        refundSettledMinor: 10000,
        refundSettledBaseMinor: undefined,
        refundStatus: "manual_pending",
      }),
      caseRow({ refundStatus: null, decisionAmountMinor: 0 }),
    );
    expect(refusal?.code).toBe("CASE_MONEY_OUT");
  });

  it("shape 5: an order the provider marked refunded refuses with nothing recorded", async () => {
    const refusal = await refusalFor(
      orderRow({ refundStatus: "refunded", refundedMinor: 0, refundSettledMinor: 0 }),
      caseRow({ refundStatus: null, decisionAmountMinor: 0 }),
    );
    expect(refusal?.code).toBe("CASE_MONEY_OUT");
  });

  it("shape 6: a fully settled refund refuses", async () => {
    const refusal = await refusalFor(
      orderRow({ refundedMinor: 8000, refundSettledMinor: 8000 }),
      caseRow({ decisionAmountMinor: 8000 }),
    );
    expect(refusal?.code).toBe("CASE_MONEY_OUT");
  });

  it("gives the two money-out shapes different sentences: only the figure arm reports an amount", async () => {
    // Both arms refuse with CASE_MONEY_OUT, so the sentence is the only thing that
    // separates them. The figure arm has an amount to report and says so in minor units;
    // the status arm's row records no amount at all, so it must not borrow that sentence -
    // on shape 5 it read "has 0 minor units settled as a refund", which states the
    // opposite of why the row refused. Pinned as a pair so a rewording of either sentence
    // survives and a merge of the two arms does not.
    const figureArm = await refusalFor(
      orderRow({ refundedMinor: 8000, refundSettledMinor: 3000 }),
      caseRow({ decisionAmountMinor: 8000 }),
    );
    const statusArm = await refusalFor(
      orderRow({ refundStatus: "refunded", refundedMinor: 0, refundSettledMinor: 0 }),
      caseRow({ refundStatus: null, decisionAmountMinor: 0 }),
    );
    expect(figureArm?.code).toBe("CASE_MONEY_OUT");
    expect(statusArm?.code).toBe("CASE_MONEY_OUT");
    expect(String(figureArm?.detail)).toContain("minor units");
    expect(String(statusArm?.detail)).not.toContain("minor units");
  });
});

describe("the reopen route on the two shapes the release depends on", () => {
  const res = () => {
    const r: any = { status: jest.fn(() => r), json: jest.fn(() => r) };
    return r;
  };

  const arrange = (order: Record<string, any>, orderCase: Record<string, any>) => {
    ledgerWrite.readShopLedger.mockResolvedValue([earning]);
    seeded({
      orders: [{ ...order }],
      order_cases: [{ ...orderCase }],
      withdrawal_requests: [],
      case_events: [],
    });
    // The row the case reads back, live from the store rather than from a copy the
    // arrangement kept for itself.
    return () => double.rows.orders[0];
  };

  it("releases this case's own reservation when nothing has settled", async () => {
    const row = arrange(orderRow({ refundedMinor: 8000, refundSettledMinor: 0 }), caseRow());
    const r = res();
    await reopenCase({ params: { id: "case-1" }, user: { id: "admin-1" }, body: {} } as any, r);
    expect(r.status).toHaveBeenCalledWith(200);
    expect(row().refundedMinor).toBe(0);
  });

  it("releases only this case's amount, leaving another case's hold where it is", async () => {
    const row = arrange(
      orderRow({ refundedMinor: 50000, refundSettledMinor: 0 }),
      caseRow({ decisionAmountMinor: 30000 }),
    );
    const r = res();
    await reopenCase({ params: { id: "case-1" }, user: { id: "admin-1" }, body: {} } as any, r);
    expect(r.status).toHaveBeenCalledWith(200);
    // The other case's 20.00 is untouched, which is what the old refusal was protecting
    // by accident and what a careless removal would have spent.
    expect(row().refundedMinor).toBe(20000);
  });

  it("releases nothing when the refusal fires", async () => {
    const row = arrange(orderRow({ refundedMinor: 8000, refundSettledMinor: 3000 }), caseRow());
    const r = res();
    await reopenCase({ params: { id: "case-1" }, user: { id: "admin-1" }, body: {} } as any, r);
    expect(r.status).toHaveBeenCalledWith(409);
    expect(row().refundedMinor).toBe(8000);
    // Nothing moved the case: the journal carries no write on it at all, which is a
    // statement about the code rather than about a mock's call history.
    expect(double.journal.filter((one) => one.startsWith("order_cases.updateMany"))).toEqual([]);
  });
});

// The latch: `refundSettledMinor` only ever rises (order-refund-record.ts:62-80 is the one
// writer and it increments), while `refundedMinor` comes back down on the writes that
// release a reservation. So an order that settled one cycle keeps a settled figure that
// nothing clears, and the refusal below is priced from it order-wide: a later case whose
// own money never moved is refused for the life of the row, and the way out of that
// refusal is a reversal path that does not exist (cases.ts, the comment on the figure
// arm). These cases pin that behaviour rather than change it - the row they belong to is
// "the settled marker latches", and it is recorded as accepted, not fixed.
describe("the settled figure latches: a released cycle still refuses every later reopen", () => {
  it("shape 7: a settled figure with the cap fully released still refuses", async () => {
    // 30.00 went back in an earlier cycle; the reservation that carried it has since been
    // released, so the order records 0 as refunded and 3000 as settled. The cap is the
    // column the old arithmetic read, and it now reads zero - the settled figure is the
    // only thing left that refuses, which is the latch.
    const refusal = await refusalFor(
      orderRow({ refundedMinor: 0, refundSettledMinor: 3000, refundStatus: "manual_pending" }),
      caseRow({ refundStatus: null, decisionAmountMinor: 0 }),
    );
    expect(refusal?.code).toBe("CASE_MONEY_OUT");
    expect(String(refusal?.detail)).toContain("3000");
  });

  it("shape 7b: the refusal does not depend on the order's refund status", async () => {
    // Same row with the status arm switched off, so the figure alone has to answer. A
    // reader who narrows the refusal to rows that also carry a refunded status lets this
    // shape through on money that already went back.
    const refusal = await refusalFor(
      orderRow({ refundedMinor: 0, refundSettledMinor: 3000, refundStatus: null }),
      caseRow({ refundStatus: null, decisionAmountMinor: 0 }),
    );
    expect(refusal?.code).toBe("CASE_MONEY_OUT");
  });
});

// The class this file was migrated for, made self-detecting: a file whose transactions
// never reach the double, or whose writes escape it, fails here rather than passing on a
// callback that ran somewhere else. afterAll, not afterEach: a refusal case that answers
// before any transaction is opened is legitimate, a file where none of them reaches the
// double is not.
afterAll(() => {
  // The same two properties transaction-double's assertTransactionRan and assertNoEscapes
  // pinned, read from the journals: at least one case opened a transaction, and between that
  // transaction's begin and its end every call arrived on the transaction client rather than
  // on the root one. A file whose route stopped entering a transaction, or whose writes
  // started escaping it, fails here instead of passing on a callback that ran somewhere else.
  const opened = doubles.filter((one) => one.journal.includes("begin"));
  expect(opened.length).toBeGreaterThan(0);
  for (const one of opened) {
    const begin = one.journal.indexOf("begin");
    const end = one.journal.lastIndexOf("end");
    expect(end).toBeGreaterThan(begin);
    const inside = one.journal.slice(begin, end + 1);
    expect(inside.filter((call) => call.endsWith("@root"))).toEqual([]);
  }
});
