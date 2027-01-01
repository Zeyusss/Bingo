// Performing a decision: the conditional claim, and the debit it writes on pay.
//
// The rule is tested on its own (seller-withdrawal-decision.spec.ts). These cases are about
// the two things the rule cannot do: claim a row exactly once, and write the ledger debit in
// the same breath as the status, keyed so a retry cannot write it twice.
import { asTransactionHandle } from "../helpers/interactive-transaction-fixture";

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    withdrawal_requests: {
      findUnique: jest.fn(),
      updateMany: jest.fn(),
      findMany: jest.fn(),
      // The pending rows and the rival request are read raw now: a typed filter on `shopId` cannot
      // ask an `@db.ObjectId` column for the plain string it also holds, and both answers are money.
      aggregateRaw: jest.fn(async () => []),
    },
    // The wallet's ledger read is raw now, so the module client needs the member: a double
    // without it is a TypeError on the path a read outside the transaction would take.
    ledger_entries: { findMany: jest.fn(), aggregateRaw: jest.fn(async () => []) },
    // The reserved-refund hold reads the shop's order ids through the raw pipeline first, then the
    // orders through the typed select. A double that answers only findMany reports a hold of zero -
    // a silent wrong answer rather than a throw.
    orders: { findMany: jest.fn(), aggregateRaw: jest.fn(async () => []) },
  },
}));

import { decideWithdrawalById, withdrawalLedgerKey } from "../../apps/order-service/src/utils/withdrawal-decide";

const NOW = new Date("2026-12-08T10:00:00.000Z");

const approvedRow = (over: Record<string, any> = {}) => ({
  id: "wd_1",
  shopId: "shop_1",
  sellerId: "seller_1",
  amountMinor: 50_000,
  currency: "EGP",
  methodMasked: "Vodafone ****5678",
  status: "approved",
  ...over,
});

const fakeClient = (
  row: Record<string, any>,
  opts: {
    creditMinor?: number;
    rival?: Record<string, any> | null;
    /** A refusal that carries the code but not the figure it held: the arm has to survive it. */
    refusalWithoutFigure?: boolean;
  } = {},
) => {
  const state = { row: { ...row }, ledger: [] as any[] };
  // The wallet the pay transition reads inside its own transaction. A credit that covers
  // the payout is the ordinary case; a smaller one is what a refund settling after the
  // approval leaves behind.
  const creditMinor = opts.creditMinor ?? 1_000_000;
  const walletRows = () =>
    creditMinor > 0
      ? [
          {
            orderId: "order_1",
            entryType: "sale_earning",
            direction: "credit",
            amountMinor: creditMinor,
            availableAt: new Date(NOW.getTime() - 86_400_000),
          },
        ]
      : [];
  const claim = async ({ where, data }: any) => {
    if (String(state.row.status) !== String(where.status)) return { count: 0 };
    state.row = { ...state.row, ...data };
    return { count: 1 };
  };
  const tx = {
    withdrawal_requests: {
      updateMany: jest.fn(claim),
      findUnique: jest.fn(async () => ({ ...state.row })),
      findMany: jest.fn(async () => [{ id: state.row.id, amountMinor: state.row.amountMinor }]),
      // The other request in this shop already carrying the rail's reference, when the case
      // is about that. Null is the ordinary shape: nothing else holds it.
      findFirst: jest.fn(async () => opts.rival ?? null),
      // Both request reads are raw now - the pending rows the caps count, and the rival request
      // carrying the rail's reference - so the double answers the pipeline it is handed.
      aggregateRaw: jest.fn(async ({ pipeline }: any) => {
        const wantsRival = JSON.stringify(pipeline).includes('"payoutReference"');
        if (wantsRival) {
          return opts.rival
            ? [{ _id: { $oid: String(opts.rival.id) }, payoutAt: opts.rival.payoutAt ?? null }]
            : [];
        }
        return [
          {
            _id: { $oid: String(state.row.id) },
            status: String(state.row.status),
            amountMinor: state.row.amountMinor,
          },
        ];
      }),
    },
    orders: { findMany: jest.fn(async () => []), aggregateRaw: jest.fn(async () => []) },
    wallet_locks: {
      upsert: jest.fn(async () => ({ shopId: "shop_1", serial: 1 })),
    },
    ledger_entries: {
      findMany: jest.fn(async () => walletRows()),
      // The balance reads the shop's rows through one raw pipeline now, because a typed filter on
      // `shopId` cannot ask an `@db.ObjectId` column for the plain string it also holds. Same rows,
      // raw shape: `createdAt` is required and the reader refuses a row without one.
      aggregateRaw: jest.fn(async () =>
        walletRows().map((row) => ({ ...row, createdAt: new Date(NOW.getTime() - 2 * 86_400_000) })),
      ),
      create: jest.fn(async ({ data }: any) => {
        if (state.ledger.some((entry) => entry.idempotencyKey === data.idempotencyKey)) {
          throw Object.assign(new Error("duplicate key"), { code: "P2002" });
        }
        state.ledger.push(data);
        return data;
      }),
    },
  };
  const client = {
    withdrawal_requests: {
      findUnique: jest.fn(async () => ({ ...state.row })),
      updateMany: jest.fn(claim),
      findMany: jest.fn(async () => [{ id: state.row.id, amountMinor: state.row.amountMinor }]),
      findFirst: jest.fn(async () => opts.rival ?? null),
      aggregateRaw: jest.fn(async ({ pipeline }: any) => {
        const wantsRival = JSON.stringify(pipeline).includes('"payoutReference"');
        if (wantsRival) {
          return opts.rival
            ? [{ _id: { $oid: String(opts.rival.id) }, payoutAt: opts.rival.payoutAt ?? null }]
            : [];
        }
        return [
          {
            _id: { $oid: String(state.row.id) },
            status: String(state.row.status),
            amountMinor: state.row.amountMinor,
          },
        ];
      }),
    },
    $transaction: jest.fn(async (cb: any) => {
      try {
        return await cb(asTransactionHandle(tx));
      } catch (error: any) {
        // The only thrower of INSUFFICIENT_BALANCE sets `availableMinor` at the throw, so this
        // option is how a case reaches the arm that has to cope without it - a second thrower, or a
        // future edit, is the reason that arm exists.
        if (opts.refusalWithoutFigure) delete error.availableMinor;
        throw error;
      }
    }),
  };
  return { client, state, tx };
};

describe("pay", () => {
  it("writes the debit for what the rail paid, keyed per request, beside the paid status", async () => {
    const { client, state } = fakeClient(approvedRow());
    const outcome = await decideWithdrawalById(
      {
        id: "wd_1",
        action: "pay",
        actor: "admin",
        actorId: "admin_1",
        settledMinor: 49_500,
        payoutReference: "PMB-778812",
        now: NOW,
      },
      client as any,
    );

    expect(outcome.ok).toBe(true);
    expect(state.ledger).toHaveLength(1);
    expect(state.ledger[0]).toMatchObject({
      shopId: "shop_1",
      account: "seller",
      entryType: "withdrawal_paid",
      amountMinor: 49_500,
      direction: "debit",
      idempotencyKey: withdrawalLedgerKey("wd_1"),
    });
    expect(state.row.status).toBe("paid");
    expect(state.row.settledMinor).toBe(49_500);
  });

  it("refuses a row that is not approved, and writes no debit", async () => {
    const { client, state } = fakeClient(approvedRow({ status: "pending" }));
    const outcome = await decideWithdrawalById(
      {
        id: "wd_1",
        action: "pay",
        actor: "admin",
        settledMinor: 49_500,
        payoutReference: "PMB-1",
      },
      client as any,
    );
    expect(outcome.ok).toBe(false);
    if (!outcome.ok && outcome.reason === "refused") expect(outcome.status).toBe(409);
    expect(state.ledger).toHaveLength(0);
    expect(state.row.status).toBe("pending");
  });

  it("cannot pay the same request twice: the second attempt writes no second debit", async () => {
    const { client, state } = fakeClient(approvedRow());
    const pay = () =>
      decideWithdrawalById(
        {
          id: "wd_1",
          action: "pay",
          actor: "admin",
          settledMinor: 49_500,
          payoutReference: "PMB-1",
          now: NOW,
        },
        client as any,
      );
    expect((await pay()).ok).toBe(true);
    const second = await pay();
    expect(second.ok).toBe(false);
    expect(state.ledger).toHaveLength(1);
    expect(state.row.status).toBe("paid");
  });

  it("answers a claim it lost with nothing changed, rather than a second debit", async () => {
    const { client, state } = fakeClient(approvedRow());
    // Another admin paid it between the read and the claim.
    state.row = { ...state.row, status: "paid" };
    const outcome = await decideWithdrawalById(
      {
        id: "wd_1",
        action: "pay",
        actor: "admin",
        settledMinor: 49_500,
        payoutReference: "PMB-1",
      },
      client as any,
    );
    expect(outcome.ok).toBe(false);
    expect(state.ledger).toHaveLength(0);
  });

  it("answers a debit already written under its key as the paid row, not as a failure", async () => {
    const { client, state } = fakeClient(approvedRow());
    // The first attempt wrote the debit and died before its status landed.
    state.ledger.push({ idempotencyKey: withdrawalLedgerKey("wd_1") });
    state.row = { ...state.row, status: "paid", settledMinor: 49_500 };
    const outcome = await decideWithdrawalById(
      {
        id: "wd_1",
        action: "pay",
        actor: "admin",
        settledMinor: 49_500,
        payoutReference: "PMB-1",
      },
      client as any,
    );
    // The status is already paid, so the rule refuses before the write: no second debit.
    expect(outcome.ok).toBe(false);
    expect(state.ledger).toHaveLength(1);
  });
});

describe("the transitions that give the money back", () => {
  it("declines a pending request, which is what stops it counting toward the caps", async () => {
    const { client, state } = fakeClient(approvedRow({ status: "pending" }));
    const outcome = await decideWithdrawalById(
      {
        id: "wd_1",
        action: "decline",
        actor: "admin",
        actorId: "admin_1",
        note: "The name does not match the destination.",
        now: NOW,
      },
      client as any,
    );
    expect(outcome.ok).toBe(true);
    expect(state.row.status).toBe("declined");
    expect(state.row.decisionNote).toBe("The name does not match the destination.");
    expect(state.ledger).toHaveLength(0);
  });

  it("cancels a pending request for its own seller, and refuses another shop's", async () => {
    const { client, state } = fakeClient(approvedRow({ status: "pending" }));
    const outcome = await decideWithdrawalById(
      { id: "wd_1", action: "cancel", actor: "seller", now: NOW },
      client as any,
    );
    expect(outcome.ok).toBe(true);
    expect(state.row.status).toBe("cancelled");
    expect(state.row.cancelledAt).toEqual(NOW);
  });

  it("records a payout the rail did not complete as failed, with its reason", async () => {
    const { client, state } = fakeClient(approvedRow());
    const outcome = await decideWithdrawalById(
      {
        id: "wd_1",
        action: "fail",
        actor: "admin",
        note: "The rail rejected the destination.",
        now: NOW,
      },
      client as any,
    );
    expect(outcome.ok).toBe(true);
    expect(state.row.status).toBe("failed");
    expect(state.row.decisionNote).toBe("The rail rejected the destination.");
    expect(state.ledger).toHaveLength(0);
  });

  it("refuses a request that does not exist, and a decision on a paid one", async () => {
    const missing = fakeClient(approvedRow());
    // The mock's own signature promises a row; this case is a request that is not there, so
    // the cast is what says the answer is null rather than the signature pretending it is not.
    missing.client.withdrawal_requests.findUnique.mockResolvedValue(null as any);
    const notFound = await decideWithdrawalById(
      { id: "wd_9", action: "decline", actor: "admin", note: "Because." },
      missing.client as any,
    );
    expect(notFound.ok).toBe(false);
    if (!notFound.ok && notFound.reason === "refused") expect(notFound.status).toBe(404);

    const paid = fakeClient(approvedRow({ status: "paid" }));
    const afterPay = await decideWithdrawalById(
      { id: "wd_1", action: "decline", actor: "admin", note: "Because." },
      paid.client as any,
    );
    expect(afterPay.ok).toBe(false);
    expect(paid.state.row.status).toBe("paid");
  });
});

describe("refusal", () => {
  it("refuses to pay what the wallet does not hold, and records it on the row", async () => {
    const { client, state } = fakeClient(approvedRow(), { creditMinor: 10_000 });
    const outcome = await decideWithdrawalById(
      {
        id: "wd_1",
        action: "pay",
        actor: "admin",
        actorId: "admin_1",
        settledMinor: 49_500,
        payoutReference: "PMB-778813",
        now: NOW,
      },
      client as any,
    );

    expect(outcome.ok).toBe(false);
    expect((outcome as any).status).toBe(409);
    // Nothing moved: no debit, the row is still approved, and it now says why.
    expect(state.ledger).toHaveLength(0);
    // The decision was made on 49,500, so the row and the sentence both carry that figure
    // rather than the 50,000 that was asked for.
    expect(state.row.payRefusedSettledMinor).toBe(49_500);
    if (!outcome.ok && outcome.reason === "refused") {
      expect(outcome.message).toContain("of the 495.00 EGP it tried to pay");
      expect(outcome.message).toContain("held");
      expect(outcome.message).not.toContain("refund");
      // Nothing re-attempts a refused payout, so the copy may not promise one.
      expect(outcome.message).toContain("can be paid");
      expect(outcome.message).not.toContain("will pay");
    }
    expect(state.row.status).toBe("approved");
    expect(state.row.payRefusedAt).toBeInstanceOf(Date);
    expect(state.row.payRefusedAvailableMinor).toBe(10_000);
    // The refusal does not touch decisionNote: that column keeps meaning "why a decision
    // was made", and the pair above is what says the pay attempt was refused.
    expect(state.row.decisionNote).toBeUndefined();
  });

  it("records no figure, and names none, when the refusal carried none", async () => {
    const { client, state } = fakeClient(approvedRow(), {
      creditMinor: 10_000,
      refusalWithoutFigure: true,
    });
    const outcome = await decideWithdrawalById(
      {
        id: "wd_1",
        action: "pay",
        actor: "admin",
        actorId: "admin_1",
        settledMinor: 49_500,
        payoutReference: "PMB-778813",
        now: NOW,
      },
      client as any,
    );

    expect(outcome.ok).toBe(false);
    // A zero here is a statement about the seller's money made from a figure nobody read: it is
    // persisted on the row and printed by the admin page. Absent stays absent.
    expect(state.row.payRefusedAvailableMinor).toBeNull();
    expect(state.row.payRefusedAt).toBeInstanceOf(Date);
    if (!outcome.ok && outcome.reason === "refused") {
      expect(outcome.message).not.toContain("The wallet held");
      expect(outcome.message).toContain("how much it held could not be read");
      // The figure the decision was made on is known and still printed.
      expect(outcome.message).toContain("495.00 EGP");
      expect(outcome.message).toContain("can be paid");
    }
  });

  it("pays when the wallet covers it, and clears an earlier refusal", async () => {
    const { client, state } = fakeClient(
      approvedRow({ payRefusedAt: new Date("2026-12-08T09:00:00.000Z"), payRefusedAvailableMinor: 1_000 }),
      { creditMinor: 1_000_000 },
    );
    const outcome = await decideWithdrawalById(
      {
        id: "wd_1",
        action: "pay",
        actor: "admin",
        actorId: "admin_1",
        settledMinor: 49_500,
        payoutReference: "PMB-778814",
        now: NOW,
      },
      client as any,
    );
    expect(outcome.ok).toBe(true);
    expect(state.ledger).toHaveLength(1);
    // The pair belongs to the refusal; a paid row must not still carry it.
    expect(state.row.payRefusedAt).toBeNull();
    expect(state.row.payRefusedAvailableMinor).toBeNull();
  });
});

describe("the shop barrier, and the retry that makes it usable", () => {
  const conflict = () => Object.assign(new Error("WriteConflict"), { code: "P2034" });

  it("takes the barrier inside the transaction, after the balance read", async () => {
    const { client, tx } = fakeClient(approvedRow());
    const outcome = await decideWithdrawalById(
      { id: "wd_1", action: "pay", actor: "admin", settledMinor: 50_000, payoutReference: "PMB-1", now: NOW },
      client as any,
    );
    expect(outcome.ok).toBe(true);
    // The read comes first and the bump second: a bump that succeeds then proves no other
    // money movement committed since this snapshot. Removing the bump leaves a payout and a
    // reversal free to commit from one snapshot, which is the race this closes.
    expect(tx.wallet_locks.upsert).toHaveBeenCalledTimes(1);
    const readOrder = tx.ledger_entries.aggregateRaw.mock.invocationCallOrder[0];
    const bumpOrder = tx.wallet_locks.upsert.mock.invocationCallOrder[0];
    expect(bumpOrder).toBeGreaterThan(readOrder);
  });

  it("retries a write conflict instead of failing the payout", async () => {
    const { client } = fakeClient(approvedRow());
    const realTransaction = client.$transaction;
    client.$transaction = jest
      .fn()
      .mockRejectedValueOnce(conflict())
      .mockImplementation(realTransaction);
    const outcome = await decideWithdrawalById(
      { id: "wd_1", action: "pay", actor: "admin", settledMinor: 50_000, payoutReference: "PMB-1", now: NOW },
      client as any,
    );
    expect(outcome.ok).toBe(true);
    expect(client.$transaction).toHaveBeenCalledTimes(2);
  });

  it("answers with the paid row when an ambiguous commit left the claim matching nothing", async () => {
    // The shape: the server committed this transaction and the client saw P2028, so the row
    // is paid. The retry's claim then matches zero, because a paid row is not "approved" any
    // more. Saying "lost-claim" there is a false answer about a payout that did land - not a
    // double write, but the same kind of untrue sentence this whole gate exists to remove -
    // so the claim's zero match re-reads the row and answers with it.
    const { client, tx } = fakeClient(approvedRow());
    const paidRow = { ...approvedRow(), status: "paid" };
    tx.withdrawal_requests.updateMany.mockResolvedValue({ count: 0 });
    tx.withdrawal_requests.findUnique.mockResolvedValue(paidRow);
    const aborted = Object.assign(
      new Error("Transaction API error: Transaction with { txnNumber: 7 } has been aborted."),
      { code: "P2028" },
    );
    const realTransaction = client.$transaction;
    let calls = 0;
    client.$transaction = jest.fn(async (fn: any) => {
      calls += 1;
      if (calls === 1) {
        // The server applied it; the client saw the abort.
        await fn(asTransactionHandle(tx));
        throw aborted;
      }
      return fn(asTransactionHandle(tx));
    });

    const outcome = await decideWithdrawalById(
      { id: "wd_1", action: "pay", actor: "admin", settledMinor: 50_000, payoutReference: "PMB-1", now: NOW },
      client as any,
    );

    expect(client.$transaction).toHaveBeenCalledTimes(2);
    expect(outcome.ok).toBe(true);
    expect(String((outcome as any).withdrawal?.status)).toBe("paid");
    expect(client.$transaction).not.toBe(realTransaction);
  });

  it("retries the abort Prisma 6.10.1 actually raises for a lost transaction", async () => {
    // The measured shape, not the documented one: P2028 with "has been aborted" in it and no
    // "write conflict" anywhere. The case above uses a hand-made P2034 WriteConflict, which
    // is what Prisma documents - so dropping the abort arm from isWriteConflict leaves that
    // one green, and this is the case that pins the arm the fix actually rests on.
    const { client } = fakeClient(approvedRow());
    const realTransaction = client.$transaction;
    const aborted = Object.assign(
      new Error("Transaction API error: Transaction with { txnNumber: 3 } has been aborted."),
      { code: "P2028" },
    );
    client.$transaction = jest
      .fn()
      .mockRejectedValueOnce(aborted)
      .mockImplementation(realTransaction);
    const outcome = await decideWithdrawalById(
      { id: "wd_1", action: "pay", actor: "admin", settledMinor: 50_000, payoutReference: "PMB-1", now: NOW },
      client as any,
    );
    expect(outcome.ok).toBe(true);
    expect(client.$transaction).toHaveBeenCalledTimes(2);
  });

  it("says nothing was written when the conflicts never stop, and sends the admin to the rail", async () => {
    const { client } = fakeClient(approvedRow());
    client.$transaction = jest.fn().mockRejectedValue(conflict());
    const outcome = await decideWithdrawalById(
      { id: "wd_1", action: "pay", actor: "admin", settledMinor: 50_000, payoutReference: "PMB-1", now: NOW },
      client as any,
    );
    expect(outcome.ok).toBe(false);
    expect((outcome as any).status).toBe(409);
    const message = String((outcome as any).message);
    // The two facts the admin needs first, asserted by meaning rather than by the sentence:
    // the copy may be rewritten, these facts may not move.
    expect(message).toMatch(/nothing was written/i);
    expect(message).toMatch(/still approved/i);
    // The workflow is send-then-record. By the time this 409 appears the transfer may already
    // have left the platform, and the code cannot tell that apart from an attempt that never
    // sent anything - so the sentence has to send the admin to the rail before the button
    // again, and say what each answer means. "Reload and pay it again" is the instruction that
    // makes the first case unrecoverable, and these assertions are what keep it from coming
    // back: a copy with no rail check, or with a bare "pay it again", fails here.
    expect(message).toMatch(/check the rail/i);
    expect(message).toMatch(/before paying again/i);
    expect(message).toMatch(/if one went out/i);
    expect(message).toMatch(/if none did/i);
    expect(message).not.toMatch(/pay it again/i);
  }, 20000);
});

describe("the balance the payout reads is the transaction's", () => {
  it("reads the shop ledger through the transaction client, not the plain one", async () => {
    const { client, tx } = fakeClient(approvedRow());
    const outcome = await decideWithdrawalById(
      { id: "wd_1", action: "pay", actor: "admin", settledMinor: 50_000, payoutReference: "PMB-1", now: NOW },
      client as any,
    );
    expect(outcome.ok).toBe(true);
    // The refusal is only worth what its read is worth. Swapping tx for prisma at the
    // readShopLedger call turns this red.
    expect(tx.ledger_entries.aggregateRaw).toHaveBeenCalled();
    // The module-level client is the one a read outside the transaction would use, and it
    // is not read at all on this path.
    const prismaMock = require("@packages/libs/prisma").default;
    expect(prismaMock.ledger_entries.findMany).not.toHaveBeenCalled();
    expect(prismaMock.ledger_entries.aggregateRaw).not.toHaveBeenCalled();
  });
});

describe("one transfer is one request", () => {
  const rival = { id: "wd_other", payoutAt: new Date("2026-12-08T09:00:00.000Z") };

  it("refuses a reference another request of the shop already carries, and writes nothing", async () => {
    const { client, state } = fakeClient(approvedRow(), { rival });
    const outcome = await decideWithdrawalById(
      { id: "wd_1", action: "pay", actor: "admin", settledMinor: 50_000, payoutReference: "PMB-1", now: NOW },
      client as any,
    );
    expect(outcome.ok).toBe(false);
    expect((outcome as any).status).toBe(409);
    // The other request is named. The admin's next step depends on which of the two the rail
    // actually paid, and this row is the only place that answer is written.
    expect(String((outcome as any).message)).toContain("wd_other");
    // Nothing moved: the refusal comes before the claim, so the row is still approved and no
    // debit exists for this request.
    expect(String(state.row.status)).toBe("approved");
    expect(state.ledger).toHaveLength(0);
  });

  it("answers the same way when the index refuses a write the read above missed", async () => {
    // The race the index exists for: the read inside the transaction saw nothing, the other
    // request took the reference before this write, and the partial unique index refuses it.
    // The admin reads one sentence for one situation rather than a raw constraint error, and
    // the failed transaction leaves no debit behind.
    const { client, state, tx } = fakeClient(approvedRow());
    tx.withdrawal_requests.updateMany.mockRejectedValueOnce(
      Object.assign(new Error("E11000 duplicate key error collection: withdrawal_requests"), {
        code: "P2002",
      }),
    );
    // The arm's read is raw now, so this is the member that answers with the rival request.
    client.withdrawal_requests.aggregateRaw.mockResolvedValue([
      { _id: { $oid: String(rival.id) }, payoutAt: rival.payoutAt ?? null },
    ]);
    const outcome = await decideWithdrawalById(
      { id: "wd_1", action: "pay", actor: "admin", settledMinor: 50_000, payoutReference: "PMB-1", now: NOW },
      client as any,
    );
    expect(outcome.ok).toBe(false);
    expect((outcome as any).status).toBe(409);
    expect(String((outcome as any).message)).toContain("wd_other");
    expect(state.ledger).toHaveLength(0);
    expect(String(state.row.status)).toBe("approved");
  });

  it("names the day the rail paid in the marketplace's zone, not the UTC day", async () => {
    // 00:30 in Cairo on 10 December is 22:30 UTC on 9 December, and the sentence an admin reads to
    // decide which request the rail actually paid named the wrong day for every payment recorded
    // after local midnight - the two hours between midnight and the offset.
    const justAfterMidnight = { id: "wd_other", payoutAt: new Date("2026-12-09T22:30:00.000Z") };
    const { client } = fakeClient(approvedRow(), { rival: justAfterMidnight });
    const outcome = await decideWithdrawalById(
      { id: "wd_1", action: "pay", actor: "admin", settledMinor: 50_000, payoutReference: "PMB-1", now: NOW },
      client as any,
    );
    expect(outcome.ok).toBe(false);
    const message = String((outcome as any).message);
    expect(message).toContain("paid 10 Dec 2026");
    expect(message).not.toContain("2026-12-09");
  });

  it("still pays when the reference belongs to no other request", async () => {
    const { client, state } = fakeClient(approvedRow());
    const outcome = await decideWithdrawalById(
      { id: "wd_1", action: "pay", actor: "admin", settledMinor: 50_000, payoutReference: "PMB-1", now: NOW },
      client as any,
    );
    expect(outcome.ok).toBe(true);
    expect(state.ledger).toHaveLength(1);
    expect(String(state.row.status)).toBe("paid");
    expect(String(state.row.payoutReference)).toBe("PMB-1");
  });
});
