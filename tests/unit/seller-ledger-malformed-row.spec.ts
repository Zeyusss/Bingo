// A row the ledger read cannot convert, and what each caller does about it.
//
// `ledger_entries.createdAt` is required in the schema and the generated filter is
// `DateTimeFilter`, so "rows where this holds a value" cannot be written in Prisma at all:
// the malformed row cannot be kept out of the read by narrowing, and the read throws
// `P2032` with the shop's whole ledger in the balance. The screen that shows a seller their
// money answered 500.
//
// Three shapes, one read. The wallet (a record, not an offer) leaves the unreadable rows out
// and says how many and which, so a smaller figure has a cause on the page. The three callers
// that decide money - the payout, the reopen, and the request for a payout - stop instead,
// with a sentence that says the ledger could not be read in full.
import { asTransactionHandle } from "../helpers/interactive-transaction-fixture";

const { orderCasesAggregateDouble } = require("../helpers/order-cases-double");

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    shops: { findUnique: jest.fn() },
    withdrawal_requests: { findUnique: jest.fn(), findMany: jest.fn() },
    seller_payout_methods: { findFirst: jest.fn() },
    ledger_entries: { findMany: jest.fn(), findFirst: jest.fn(async () => null) },
    order_cases: { aggregateRaw: jest.fn(async () => []), findUnique: jest.fn(), findFirst: jest.fn() },
    case_events: { findMany: jest.fn(), create: jest.fn() },
    orders: { findUnique: jest.fn(), findMany: jest.fn(), updateMany: jest.fn() },
    // Declared, not defaulted: the ledger's reads ask which payments carry an uncleared drift,
    // and a double without the member is a TypeError rather than a silent empty answer.
    payment_drifts: { findMany: jest.fn(async () => []) },
    $transaction: jest.fn(),
  },
}));
jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => {
  const actual = jest.requireActual("../../apps/order-service/src/utils/seller-ledger-write");
  return {
    ...actual,
    // The read itself stays real: the point of these cases is the path through it.
    readShopLedger: actual.readShopLedger,
    heldMinorForShop: jest.fn(async () => 0),
    reservedRefundHoldMinorForShop: jest.fn(async () => 0),
    paidDirectlyToSellerMinor: jest.fn(async () => 0),
    // `unattributedMinorForShop` and `feeUnknownForShop` stay REAL: both begin at
    // `ledgerStartOf`, which is the second place a malformed row was turning the wallet into
    // a 500 after the balance read itself was fixed. A double that answered them with zeros
    // would have hidden exactly that.
    discountMinorForShop: jest.fn(async () => 0),
    syncSellerLedgerForOrder: jest.fn(async () => {}),
  };
});
jest.mock("../../apps/order-service/src/utils/seller-ledger-gap", () => {
  const actual = jest.requireActual("../../apps/order-service/src/utils/seller-ledger-gap");
  // The real module by default, so the healthy-ledger cases run the code that ships; the
  // refusal cases override it with a gap rather than building a database that has one.
  return { ...actual, readShopLedgerWithGaps: jest.fn(actual.readShopLedgerWithGaps) };
});
jest.mock("../../apps/order-service/src/utils/case-decision", () => ({
  decideCase: jest.fn(),
  settleManualRefund: jest.fn(),
  setFundsFrozen: jest.fn(async () => {}),
}));
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  __esModule: true,
  logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import prisma from "@packages/libs/prisma";
import { guardSharedDouble } from "../helpers/shared-double-guard";
import { readShopLedgerWithGaps } from "../../apps/order-service/src/utils/seller-ledger-gap";
import { getSellerWallet } from "../../apps/order-service/src/controllers/order/wallet";
import { requestWithdrawal } from "../../apps/order-service/src/controllers/order/withdrawals";
import { reopenCase } from "../../apps/order-service/src/controllers/order/cases";
// The mocked client is created once at module load and never re-created, so its members outlive a
// case. The transaction handles here are built per case, so those cannot leak; the client's own
// members can, and no hook put them back. Ten of the sixteen were armed and left installed, and the
// guard named them one case at a time: this file reds from the second case on until each is put back.
// They are reset below, with the answer the module declared where it declared one, and per the rule a
// member a file resets is not watched. The reset is registered before the guard so the guard compares
// the state a case actually starts from.
beforeEach(() => {
  jest.clearAllMocks();
  db.shops.findUnique.mockReset();
  db.withdrawal_requests.findMany.mockReset();
  db.ledger_entries.findMany.mockReset();
  db.ledger_entries.findFirst.mockReset();
  db.ledger_entries.findFirst.mockImplementation(async () => null);
  db.order_cases.findUnique.mockReset();
  db.order_cases.findFirst.mockReset();
  db.case_events.findMany.mockReset();
  db.orders.findUnique.mockReset();
  db.orders.findMany.mockReset();
  db.$transaction.mockReset();
});
guardSharedDouble("seller-ledger-malformed client", prisma as any, [
  "withdrawal_requests.findUnique",
  "seller_payout_methods.findFirst",
  "order_cases.aggregateRaw",
  "case_events.create",
  "orders.updateMany",
  "payment_drifts.findMany",
]);

const db = prisma as any;
const gapRead = readShopLedgerWithGaps as jest.MockedFunction<typeof readShopLedgerWithGaps>;

const res = () => {
  const r: any = { statusCode: 0, body: null };
  r.status = (code: number) => {
    r.statusCode = code;
    return r;
  };
  r.json = (body: any) => {
    r.body = body;
    return r;
  };
  return r;
};

// A ledger with one row that cannot be converted, as the database hands it over: the row is
// there and its date is not. The double evaluates the query - it filters by the ids the
// caller asked for and only throws for a row that is actually in the result - because a
// double that answers instead of evaluating would pass whichever way the code asked.
const ledgerRow = (id: string, over: Record<string, any> = {}) => ({
  id,
  orderId: `order-${id}`,
  entryType: "sale_earning",
  direction: "credit",
  amountMinor: 100_00,
  availableAt: new Date("2026-12-01T00:00:00.000Z"),
  memo: null,
  createdAt: new Date("2026-12-01T00:00:00.000Z"),
  ...over,
});

const malformedLedgerClient = (rows: any[], malformedId: string) => ({
  ledger_entries: {
    findMany: jest.fn(async ({ where, select }: any) => {
      let out = rows;
      if (where?.id?.in) out = out.filter((row) => where.id.in.includes(row.id));
      if (where?.id?.notIn) out = out.filter((row) => !where.id.notIn.includes(row.id));
      if (select?.createdAt && out.some((row) => row.id === malformedId)) {
        throw Object.assign(
          new Error(
            "Error converting field `createdAt` of expected non-nullable type `DateTime`, found incompatible value `null`.",
          ),
          { code: "P2032" },
        );
      }
      return out.map((row) => {
        const picked: any = {};
        for (const key of Object.keys(select ?? {})) picked[key] = row[key];
        return picked;
      });
    }),
  },
});

// The shop's own store: rows it can date, one it cannot, and nothing else. The malformed row is
// the oldest, so `ledgerStartOf` meets it first - which is how the wallet answered 500 even
// after the balance read was made tolerant.
const conversionError = () =>
  Object.assign(
    new Error(
      "Error converting field `createdAt` of expected non-nullable type `DateTime`, found incompatible value `null`.",
    ),
    { code: "P2032" },
  );

const storeClient = (rows: any[], malformedId: string) => ({
  ledger_entries: {
    findMany: jest.fn(async ({ where, select }: any) => {
      let out = rows;
      if (where?.id?.in) out = out.filter((row) => where.id.in.includes(row.id));
      if (where?.id?.notIn) out = out.filter((row) => !where.id.notIn.includes(row.id));
      if (select?.createdAt && out.some((row) => row.id === malformedId)) throw conversionError();
      return out.map((row) => {
        const picked: any = {};
        for (const key of Object.keys(select ?? {})) picked[key] = row[key];
        return picked;
      });
    }),
    findFirst: jest.fn(async ({ where, select }: any) => {
      const out = rows.filter((row) => !(where?.id?.notIn ?? []).includes(row.id));
      const oldest = out[0];
      if (oldest && oldest.id === malformedId) throw conversionError();
      return oldest ? { createdAt: oldest.createdAt } : null;
    }),
  },
  orders: { findMany: jest.fn(async () => []) },
});

describe("the read that survives a row it cannot convert", () => {
  it("leaves the malformed row out and names it, keeping the rest", async () => {
    const rows = [ledgerRow("a"), ledgerRow("bad", { createdAt: null }), ledgerRow("c")];
    const client = malformedLedgerClient(rows, "bad");

    const read = await readShopLedgerWithGaps("shop-1", {}, client as any);

    expect(read.rows.map((row) => row.orderId)).toEqual(["order-a", "order-c"]);
    expect(read.gap).toEqual({ count: 1, ids: ["bad"] });
  });

  it("costs one read and no gap when every row converts", async () => {
    const client = malformedLedgerClient([ledgerRow("a"), ledgerRow("b")], "none");

    const read = await readShopLedgerWithGaps("shop-1", {}, client as any);

    expect(read.gap).toEqual({ count: 0, ids: [] });
    expect(read.rows).toHaveLength(2);
    expect(client.ledger_entries.findMany).toHaveBeenCalledTimes(1);
  });

  it("rethrows a failure that is not about a value it cannot convert", async () => {
    const client = {
      ledger_entries: {
        findMany: jest.fn(async () => {
          throw Object.assign(new Error("connection closed"), { code: "P1017" });
        }),
      },
    };

    await expect(readShopLedgerWithGaps("shop-1", {}, client as any)).rejects.toThrow("connection closed");
  });
});

describe("the wallet reports the gap instead of a 500", () => {
  beforeEach(() => jest.clearAllMocks());

  it("answers with the figures it could read, and names the rows it could not", async () => {
    const rows = [ledgerRow("bad", { createdAt: null }), ledgerRow("a")];
    const client = storeClient(rows, "bad");
    db.shops.findUnique.mockResolvedValue({ id: "shop-1" });
    db.withdrawal_requests.findMany.mockResolvedValue([]);
    // Every ledger read in the route goes through the store, including the two figures that
    // begin at `ledgerStartOf`: nothing here is stubbed to answer what the case wants.
    db.ledger_entries.findMany.mockImplementation(client.ledger_entries.findMany);
    db.ledger_entries.findFirst.mockImplementation(client.ledger_entries.findFirst);
    db.orders.findMany.mockResolvedValue([]);

    const response = res();
    await getSellerWallet({ seller: { id: "seller-1" } } as any, response, jest.fn());

    // The 500 this row was filed for: the oldest row has a date the driver cannot convert.
    expect(response.statusCode).toBe(200);
    expect(response.body.wallet.ledgerGapCount).toBe(1);
    expect(response.body.wallet.ledgerGapEntryIds).toEqual(["bad"]);
    expect(response.body.wallet.caveat).toContain("1 row(s) of your ledger could not be read");
    expect(response.body.statement).toHaveLength(1);
  });

  it("says nothing about a gap when there is none", async () => {
    db.shops.findUnique.mockResolvedValue({ id: "shop-1" });
    db.withdrawal_requests.findMany.mockResolvedValue([]);
    db.ledger_entries.findMany.mockResolvedValue([]);
    db.ledger_entries.findFirst.mockResolvedValue(null);
    db.orders.findMany.mockResolvedValue([]);
    gapRead.mockResolvedValueOnce({ rows: [], gap: { count: 0, ids: [] } });

    const response = res();
    await getSellerWallet({ seller: { id: "seller-1" } } as any, response, jest.fn());

    expect(response.body.wallet.ledgerGapCount).toBe(0);
    expect(response.body.wallet.caveat).not.toContain("could not be read");
  });
});

describe("the money callers stop rather than decide on an incomplete ledger", () => {
  beforeEach(() => jest.clearAllMocks());

  it("a payout is refused, and nothing is paid", async () => {
    const { decideWithdrawalById } = require("../../apps/order-service/src/utils/withdrawal-decide");
    gapRead.mockResolvedValueOnce({ rows: [], gap: { count: 1, ids: ["bad-1"] } });
    const claim = jest.fn(async () => ({ count: 1 }));
    const write = jest.fn();
    const row = { id: "wd_1", shopId: "shop-1", sellerId: "seller-1", amountMinor: 50_00, currency: "EGP", status: "approved" };
    const tx = {
      withdrawal_requests: { findMany: jest.fn(async () => []), updateMany: claim, findUnique: jest.fn(async () => row), findFirst: jest.fn(async () => null) },
      wallet_locks: { upsert: jest.fn() },
      ledger_entries: { findMany: jest.fn(async () => []), create: write },
      orders: { findMany: jest.fn(async () => []) },
    };
    const client = {
      withdrawal_requests: { findUnique: jest.fn(async () => row), updateMany: claim, findMany: jest.fn(async () => []), findFirst: jest.fn(async () => null) },
      $transaction: jest.fn(async (cb: any) => cb(asTransactionHandle(tx))),
    };

    const outcome = await decideWithdrawalById(
      { id: "wd_1", action: "pay", actor: "admin", actorId: "admin_1", settledMinor: 49_00, payoutReference: "PMB-1" },
      client as any,
    );

    expect(outcome.ok).toBe(false);
    if (!outcome.ok && outcome.reason === "refused") {
      expect(outcome.status).toBe(409);
      expect(outcome.message).toContain("no readable date");
    }
    expect(write).not.toHaveBeenCalled();
    expect(claim).not.toHaveBeenCalled();
  });

  it("a reopen is refused, and the case is left as it was", async () => {
    db.order_cases.findFirst.mockResolvedValue({
      id: "case-1",
      orderId: "order-1",
      userId: "buyer-1",
      shopId: "shop-1",
      status: "decided",
      decidedAt: new Date(),
      refundStatus: null,
      decisionAmountMinor: null,
    });
    db.order_cases.findUnique.mockResolvedValue({
      id: "case-1",
      orderId: "order-1",
      userId: "buyer-1",
      shopId: "shop-1",
      status: "decided",
      decidedAt: new Date(),
      refundStatus: null,
      decisionAmountMinor: null,
    });
    db.orders.findUnique.mockResolvedValue({ id: "order-1", shopId: "shop-1", status: "paid", refundedMinor: 0 });
    db.withdrawal_requests.findMany.mockResolvedValue([]);
    db.case_events.findMany.mockResolvedValue([]);
    const update = jest.fn(async () => ({ count: 1 }));
    db.$transaction.mockImplementation(async (cb: any) =>
      cb(asTransactionHandle({
        // The reopen guard asks this order's cases for one stamped with an unrecorded payout
        // (row 2337); none is stamped here, so that arm answers nothing and the ledger arm is
        // the one under test.
        order_cases: {
          updateMany: update,
          findMany: jest.fn(async () => []),
          findFirst: jest.fn(async () => null),
          // The reopen guard reads this order's cases through `readOrderCases`, which asks the
          // aggregation for both id types (row 2458). The shared double answers it with no rows,
          // which is what this case means: nothing is stamped, so the ledger arm is under test.
          aggregateRaw: orderCasesAggregateDouble([]),
        },
        case_events: { create: jest.fn() },
        orders: {
          findUnique: jest.fn(async () => ({
            id: "order-1",
            shopId: "shop-1",
            status: "paid",
            refundedMinor: 0,
            refundedSettledMinor: 0,
            refundStatus: null,
          })),
          findMany: jest.fn(async () => []),
          updateMany: jest.fn(async () => ({ count: 1 })),
        },
        withdrawal_requests: { findMany: jest.fn(async () => []) },
        ledger_entries: {
          findMany: jest.fn(async () => []),
          findFirst: jest.fn(async () => null),
          count: jest.fn(async () => 0),
        },
      })),
    );
    gapRead.mockResolvedValueOnce({ rows: [], gap: { count: 1, ids: ["bad-1"] } });

    const response = res();
    await reopenCase({ params: { id: "case-1" }, user: { id: "admin-1" }, body: {} } as any, response, jest.fn());

    expect(response.statusCode).toBe(409);
    expect(response.body.message).toContain("no readable date");
    expect(update).not.toHaveBeenCalled();
  });

  // The gap read runs inside the transaction, and a statement that fails leaves that
  // transaction unable to run the recovery reads. These two cases give the transaction a
  // ledger read that always fails, which is what the money lane measured on a real store, and
  // assert the route still answers the refusal instead of letting the P2032 become a 500.
  it("a payout is refused even when the transaction cannot run the recovery read", async () => {
    const { decideWithdrawalById } = require("../../apps/order-service/src/utils/withdrawal-decide");
    const rows = [ledgerRow("bad", { createdAt: null }), ledgerRow("a")];
    const outer = storeClient(rows, "bad");
    const row = { id: "wd_1", shopId: "shop-1", sellerId: "seller-1", amountMinor: 50_00, currency: "EGP", status: "approved" };
    const claim = jest.fn(async () => ({ count: 1 }));
    const write = jest.fn();
    const tx = {
      withdrawal_requests: {
        findMany: jest.fn(async () => []),
        updateMany: claim,
        findUnique: jest.fn(async () => row),
        findFirst: jest.fn(async () => null),
      },
      wallet_locks: { upsert: jest.fn() },
      ledger_entries: {
        findMany: jest.fn(async () => {
          throw conversionError();
        }),
      },
      orders: { findMany: jest.fn(async () => []) },
    };
    const client = {
      ...outer,
      withdrawal_requests: { findUnique: jest.fn(async () => row), updateMany: claim, findMany: jest.fn(async () => []), findFirst: jest.fn(async () => null) },
      $transaction: jest.fn(async (cb: any) => cb(asTransactionHandle(tx))),
    };

    const outcome = await decideWithdrawalById(
      { id: "wd_1", action: "pay", actor: "admin", actorId: "admin_1", settledMinor: 49_00, payoutReference: "PMB-1" },
      client as any,
    );

    expect(outcome.ok).toBe(false);
    if (!outcome.ok && outcome.reason === "refused") {
      expect(outcome.status).toBe(409);
      expect(outcome.message).toContain("no readable date");
    }
    expect(write).not.toHaveBeenCalled();
    expect(claim).not.toHaveBeenCalled();
  });

  it("a reopen is refused even when the transaction cannot run the recovery read", async () => {
    const rows = [ledgerRow("bad", { createdAt: null }), ledgerRow("a")];
    const outer = storeClient(rows, "bad");
    const theCase = {
      id: "case-1",
      orderId: "order-1",
      userId: "buyer-1",
      shopId: "shop-1",
      status: "decided",
      decidedAt: new Date(),
      refundStatus: null,
      decisionAmountMinor: null,
    };
    db.order_cases.findFirst.mockResolvedValue(theCase);
    db.order_cases.findUnique.mockResolvedValue(theCase);
    db.orders.findUnique.mockResolvedValue({ id: "order-1", shopId: "shop-1", status: "paid", refundedMinor: 0 });
    db.withdrawal_requests.findMany.mockResolvedValue([]);
    db.case_events.findMany.mockResolvedValue([]);
    db.ledger_entries.findMany.mockImplementation(outer.ledger_entries.findMany);
    db.ledger_entries.findFirst.mockImplementation(outer.ledger_entries.findFirst);
    const update = jest.fn(async () => ({ count: 1 }));
    db.$transaction.mockImplementation(async (cb: any) =>
      cb(asTransactionHandle({
        // The reopen guard asks this order's cases for one stamped with an unrecorded payout
        // (row 2337); none is stamped here, so that arm answers nothing and the ledger arm is
        // the one under test.
        order_cases: {
          updateMany: update,
          findMany: jest.fn(async () => []),
          findFirst: jest.fn(async () => null),
        },
        case_events: { create: jest.fn() },
        orders: {
          findUnique: jest.fn(async () => ({
            id: "order-1",
            shopId: "shop-1",
            status: "paid",
            refundedMinor: 0,
            refundedSettledMinor: 0,
            refundStatus: null,
          })),
          findMany: jest.fn(async () => []),
          updateMany: jest.fn(async () => ({ count: 1 })),
        },
        withdrawal_requests: { findMany: jest.fn(async () => []) },
        ledger_entries: {
          findMany: jest.fn(async () => {
            throw conversionError();
          }),
          findFirst: jest.fn(async () => {
            throw conversionError();
          }),
          count: jest.fn(async () => 0),
        },
      })),
    );

    const response = res();
    await reopenCase({ params: { id: "case-1" }, user: { id: "admin-1" }, body: {} } as any, response, jest.fn());

    expect(response.statusCode).toBe(409);
    expect(response.body.message).toContain("no readable date");
    expect(update).not.toHaveBeenCalled();
  });

  it("a withdrawal request is refused, and nothing is requested", async () => {
    db.shops.findUnique.mockResolvedValue({ id: "shop-1" });
    db.withdrawal_requests.findUnique.mockResolvedValue(null);
    db.seller_payout_methods.findFirst.mockResolvedValue(null);
    gapRead.mockResolvedValueOnce({ rows: [], gap: { count: 1, ids: ["bad-1"] } });
    const create = jest.fn();
    db.withdrawal_requests.create = create;

    const response = res();
    await requestWithdrawal(
      {
        seller: { id: "seller-1" },
        body: { amountMinor: 50_00, currency: "EGP", methodId: "", idempotencyKey: "" },
      } as any,
      response,
      jest.fn(),
    );

    expect(response.statusCode).toBe(409);
    // The sentence a seller reads, whole. It names no ledger and no row, says nothing was
    // requested, and says the repair is ours rather than offering a retry that cannot work.
    // The admin's own two variants of this refusal are in withdrawal-decide.ts and cases.ts
    // and are left in their words: they are read by an operator, not by a seller.
    expect(response.body.message).toBe(
      "We cannot work out how much you can ask for right now: part of this shop's payment history cannot be read yet, and we will not quote a figure we cannot stand behind. Nothing was requested and nothing was changed. This is ours to repair, and the amount will be available once it is.",
    );
    expect(create).not.toHaveBeenCalled();
  });
});
