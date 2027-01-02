// Reopening a decided case says its payout is not happening, so the amount the
// decision held against the order has to come back off. When it cannot, that is
// money the order still counts as refunded for nothing, and it is recorded.
// The reopen asks the wallet whether re-holding the order would take back money the
// shop no longer holds. These scenarios are about the case row, so the wallet answers
// "nothing held, nothing to take back".
jest.mock("../../apps/order-service/src/utils/seller-ledger-write", () => ({
  readShopLedger: jest.fn(async () => []),
  heldMinorForShop: jest.fn(async () => 0),
  reservedRefundHoldMinorForShop: jest.fn(async () => 0),
  syncSellerLedgerQuietly: jest.fn(async () => {}),
}));

// The balance the reopen prices is read through the gap machinery; these cases state its rows.
jest.mock("../../apps/order-service/src/utils/seller-ledger-gap", () => ({
  readShopLedgerWithGaps: jest.fn(async () => ({ rows: [], gap: { count: 0, ids: [] } })),
}));

jest.mock("@packages/libs/prisma", () => {
  const tx = {
    case_reopen_requests: {
      findFirst: jest.fn(async () => null),
      findMany: jest.fn(async () => []),
      create: jest.fn(async (args: any) => args?.data ?? {}),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
    order_cases: { findFirst: jest.fn(async () => null), aggregateRaw: jest.fn(async () => []), findMany: jest.fn(async () => []), update: jest.fn(), updateMany: jest.fn() },
    orders: { findUnique: jest.fn(), updateMany: jest.fn() },
    case_events: { create: jest.fn() },
    // The release now says what it released on the order's own log, in the same transaction. The
    // log is empty here and the raw command answers the version move, which is what an append
    // needs; these cases are about the figure and the status, not about the event's own numbers.
    $runCommandRaw: require("../helpers/raw-command").rawCommandDouble(),
    order_events: {
      findMany: jest.fn(async () => []),
      findUnique: jest.fn(async () => null),
      create: jest.fn(async (args: any) => args?.data ?? {}),
    },
    // The seller-side guard reads the ledger and the shop's payouts; nothing
    // released and nothing paid in this scenario.
    ledger_entries: { findMany: jest.fn(async () => []), findFirst: jest.fn(async () => null), count: jest.fn(async () => 0) },
    withdrawal_requests: { findFirst: jest.fn(async () => null), findMany: jest.fn(async () => []), aggregateRaw: jest.fn(async () => []) },
  };
  const prisma: any = {
    case_reopen_requests: {
      findFirst: jest.fn(async () => null),
      findMany: jest.fn(async () => []),
      create: jest.fn(async (args: any) => args?.data ?? {}),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
    order_cases: { findFirst: jest.fn(async () => null), findUnique: jest.fn(), update: jest.fn() },
    $transaction: jest.fn(async (fn: any) => fn(require("../helpers/interactive-transaction-fixture").asTransactionHandle(tx))),
  };
  prisma.__tx = tx;
  return { __esModule: true, default: prisma };
});

jest.mock("@packages/error-handler/send-api-error", () => ({
  sendApiError: jest.fn((res: any, code: number, message: string) => res.status(code).json({ message })),
}));

// The real module with only the functions this file decides about stubbed. An enumerated factory
// here is what let `clearDecidedMarker` go missing when the reopen started calling it: the import
// was undefined, the await threw inside the route, and the spec reported the throw as its own.
// The reopen now reaches Redis (it clears the decided marker), so this spec needs a store rather
// than the real client: without one it gets ECONNREFUSED, answers through the route's catch, and
// ioredis holds the process open.
jest.mock("@packages/libs/redis", () => require("../helpers/redis-module-double").redisModuleDouble());
jest.mock("../../apps/order-service/src/utils/case-decision", () => {
  const actual = jest.requireActual("../../apps/order-service/src/utils/case-decision");
  return { ...actual, decideCase: jest.fn(), settleManualRefund: jest.fn(), setFundsFrozen: jest.fn(async () => {}) };
});

const prisma = require("@packages/libs/prisma").default;
const redis = require("@packages/libs/redis").default;
const { reopenCase } = require("../../apps/order-service/src/controllers/order/cases");
const { readShopLedgerWithGaps } = require("../../apps/order-service/src/utils/seller-ledger-gap");
const { WalletFiguresUnreadable } = require("@packages/utils/seller-ledger");

const res = () => {
  const r: any = { status: jest.fn(() => r), json: jest.fn(() => r) };
  return r;
};

const decidedCashCase = {
  id: "case-1",
  orderId: "order-1",
  status: "decided",
  decidedAt: new Date(),
  refundStatus: "manual_pending",
  decisionAmountMinor: 30_00,
  reopenedAt: null,
};

beforeEach(() => {
  jest.clearAllMocks();
  // The shared raw double keeps a version store per order for the life of the file; each case
  // models a fresh row, so the store goes back to where that row is before it runs.
  require("../helpers/raw-command").resetRawCommandDoubles();
  prisma.order_cases.findUnique.mockResolvedValue({ ...decidedCashCase });
  prisma.__tx.orders.findUnique.mockResolvedValue({ refundedMinor: 30_00, refundStatus: "manual_pending" });
  prisma.__tx.orders.updateMany.mockResolvedValue({ count: 1 });
  // The case write is guarded: it lands only if the row is still the one read.
  prisma.__tx.order_cases.updateMany.mockResolvedValue({ count: 1 });
});

describe("reopening a cash case", () => {
  it("takes the reservation back off the order", async () => {
    redis.__store.set("case-decision:case-1", "decided");
    const r = res();
    await reopenCase({ params: { id: "case-1" }, user: { id: "admin-1" }, body: {} } as any, r);

    // Row 2035: the release is a compare-and-set on the state the reservation sits in, and on the
    // settled marker it is floored against. The figure is written absolutely rather than as a
    // decrement, because the floor is a figure: max(recorded - amount, marker). The claim is the
    // one writer's now, built as a list of conjuncts, so this reads the list.
    const releaseWrite = prisma.__tx.orders.updateMany.mock.calls
      .map(([arg]: any[]) => arg)
      .find((arg: any) => "refundedMinor" in (arg?.data ?? {}));
    expect(JSON.stringify(releaseWrite?.where)).toEqual(
      expect.stringContaining(
        JSON.stringify({ refundStatus: { in: ["pending", "manual", "manual_pending", "unverified"] } }),
      ),
    );
    expect(JSON.stringify(releaseWrite?.where)).toEqual(expect.stringContaining(JSON.stringify({ refundedMinor: 30_00 })));
    expect(releaseWrite?.data).toEqual({ refundedMinor: 0, updatedAt: expect.any(Date) });
    expect(r.status).toHaveBeenCalledWith(200);
    // The reopen no longer clears the marker: it stays for the round it ended, and the next decision
    // is admitted because that marker names a round the case has left.
    expect(redis.__store.get("case-decision:case-1")).toBe("decided");
    expect(r.json).toHaveBeenCalledWith({ reopened: true, reservationReleased: true });
    // The reopen writes only the row the admin read: its status and the decidedAt
    // it carried. A decision landing in the window changes both, so a loosened
    // matcher here would let an unguarded write through unnoticed.
    expect(prisma.__tx.order_cases.updateMany).toHaveBeenCalledWith({
      where: { id: "case-1", status: "decided", decidedAt: decidedCashCase.decidedAt },
      data: expect.objectContaining({ status: "open", decidedAt: null }),
    });
    expect(prisma.__tx.case_events.create).not.toHaveBeenCalledWith({
      data: expect.objectContaining({ kind: "reservation_release_skipped" }),
    });
  });

  it("says on the order's own log what it took off, under the decision's key", async () => {
    // The column going down with nothing on the log is the defect this pins: the fold's committed
    // figure is the sum of the commitments less every release, so a release the log never hears
    // about leaves every reader of the fold reporting money the row no longer holds. The key is the
    // decision being undone - the case and the round it was decided in - so a retried reopen finds
    // its row rather than appending a second release.
    const r = res();
    await reopenCase({ params: { id: "case-1" }, user: { id: "admin-1" }, body: {} } as any, r);

    const appended = prisma.__tx.order_events.create.mock.calls.map(([arg]: any) => arg.data);
    expect(appended).toEqual([
      {
        orderId: "order-1",
        seq: 1,
        at: expect.any(Date),
        kind: "refund_released",
        actorType: "admin",
        actorId: "admin-1",
        idempotencyKey: "refund_released:order-1:case-decision:case-1:released",
        data: { amountMinor: 30_00 },
      },
    ]);
  });

  it("does not reset the case when the order's refund moved out from under it", async () => {
    // The order write is guarded on manual_pending, and the guard can miss: the
    // webhook flips an unattributed refund to "manual", or a person settles it
    // by hand. Resetting the case anyway dropped its manual_pending while the
    // order kept a refund-queue row owing the whole total with no case behind it,
    // and a new decision on the reopened case could pay that total again. The
    // count is read, and a miss rolls the reopen back.
    prisma.__tx.orders.updateMany.mockImplementation(async (arg: any) =>
      arg?.data && "refundStatus" in arg.data ? { count: 0 } : { count: 1 },
    );
    // Both fields on every read: the release reads the figure and the status together now,
    // and the status is what the clear below misses on.
    prisma.__tx.orders.findUnique.mockImplementation(async () => ({
      refundedMinor: 30_00,
      refundStatus: "manual",
    }));

    const r = res();
    await reopenCase({ params: { id: "case-1" }, user: { id: "admin-1" }, body: {} } as any, r);

    expect(r.status).toHaveBeenCalledWith(409);
    expect(r.json.mock.calls[0][0].message).toContain("no longer the one this case is holding");
    expect(r.json.mock.calls[0][0].message).toContain("manual");
    // Nothing of the reopen stands: no reopened event, and the response is a
    // refusal rather than a reopened case with a queue row nobody can clear.
    expect(
      prisma.__tx.case_events.create.mock.calls.filter(([arg]: any) => arg?.data?.kind === "reopened"),
    ).toHaveLength(0);
    expect(r.json.mock.calls[0][0]).not.toHaveProperty("reopened");
  });

  it("refuses the reopen on an order whose refund has already gone back", async () => {
    // Row 2035, seen from this caller. A case can still read manual_pending while the order
    // has moved on, and the refusal happens before any release is attempted: an order whose
    // refund already went back is not one a case can be reopened against.
    prisma.__tx.orders.findUnique.mockResolvedValue({ refundedMinor: 30_00, refundStatus: "refunded" });

    const r = res();
    const next = jest.fn();
    await reopenCase({ params: { id: "case-1" }, user: { id: "admin-1" }, body: {} } as any, r, next);

    expect(r.status).toHaveBeenCalledWith(409);
    expect(r.json.mock.calls[0][0].message).toContain("Money has already gone back on this order");
    expect(next).not.toHaveBeenCalled();
    // Nothing was attempted against the order's figure and nothing of the reopen stands.
    expect(prisma.__tx.orders.updateMany).not.toHaveBeenCalled();
    expect(prisma.__tx.order_cases.updateMany).not.toHaveBeenCalled();
    expect(
      prisma.__tx.case_events.create.mock.calls.filter(([arg]: any) => arg?.data?.kind === "reopened"),
    ).toHaveLength(0);
  });

  it("refuses the reopen when the release cannot match the order's status", async () => {
    // The other half, and it reads differently to the operator. A row stamped "disputed", or
    // one whose status was cleared, passes the refusal above and reaches the release - the
    // case is still manual_pending, so this route tries to take its reservation back off. The
    // clause asks the order's status, the row is not in a holding state, the write matches
    // nothing, and the helper answers conflict.
    //
    // The conflict is the route's own refusal: an operator told "reload and check" can act,
    // where an error thrown through next() is a broken money flow. It leaves as the same
    // refusal the clear raises when it misses, and it names the status the release read,
    // because that status is the whole of the release's condition - the figure half compares
    // the Int it read with the integer it rounds to, so it cannot miss through this app. The
    // other refusal above keeps its own wording: there the money already went back.
    for (const orderStatus of ["disputed", null]) {
      jest.clearAllMocks();
      prisma.order_cases.findUnique.mockResolvedValue({ ...decidedCashCase });
      prisma.__tx.orders.findUnique.mockResolvedValue({ refundedMinor: 30_00, refundStatus: orderStatus });
      prisma.__tx.orders.updateMany.mockResolvedValue({ count: 0 });
      prisma.__tx.order_cases.updateMany.mockResolvedValue({ count: 1 });

      const r = res();
      const next = jest.fn();
      await reopenCase(
        { params: { id: "case-1" }, user: { id: "admin-1" }, body: {} } as any,
        r,
        next,
      );

      expect({ orderStatus, status: r.status.mock.calls[0]?.[0] }).toEqual({ orderStatus, status: 409 });
      expect({
        orderStatus,
        message: String(r.json.mock.calls[0]?.[0]?.message ?? ""),
      }).toEqual({
        orderStatus,
        message: `This order's refund is no longer the one this case is holding (it reads "${orderStatus ?? "unset"}"), so the case was not reopened and nothing was changed. Check the order's refund before trying again.`,
      });
      expect(next).not.toHaveBeenCalled();
      // The case row is untouched: no reopen, no cleared reservation on a row that still
      // counts it.
      expect(prisma.__tx.order_cases.updateMany).not.toHaveBeenCalled();
      expect(
        prisma.__tx.case_events.create.mock.calls.filter(([arg]: any) => arg?.data?.kind === "reopened"),
      ).toHaveLength(0);
      // And the write that refused asked for a holding state.
      const release = prisma.__tx.orders.updateMany.mock.calls
        .map(([arg]: any[]) => arg)
        .filter((arg: any) => "refundedMinor" in (arg?.data ?? {}));
      expect(release).toHaveLength(1);
      // The clause is one level in now that the release is routed through the one writer, so this
      // reads the conjuncts rather than the object: a write that lost the clause still reds.
      const conjuncts = JSON.stringify(release[0].where);
      expect(conjuncts).toContain(
        JSON.stringify({ refundStatus: { in: ["pending", "manual", "manual_pending", "unverified"] } }),
      );
    }
  });

  it("answers a lost write conflict with the reload sentence, not a 500", async () => {
    // The reopen's transaction touches the order's refund, the case row and the freeze. When
    // another writer lands inside that window - a hand settle, the webhook, a second admin -
    // MongoDB aborts the transaction server-side and Prisma raises P2034, so the guarded writes
    // below never get the chance to miss and the route's own 409 sentences never run. Nothing
    // was written, which is the same fact the CASE_MOVED sentence describes; the admin should
    // read it rather than "The server had a problem with that request".
    const r = res();
    const next = jest.fn();
    prisma.$transaction.mockRejectedValueOnce(
      Object.assign(
        new Error("Transaction failed due to a write conflict or a deadlock. Please retry your transaction"),
        { code: "P2034" },
      ),
    );

    await reopenCase({ params: { id: "case-1" }, user: { id: "admin-1" }, body: {} } as any, r, next);

    expect(r.status).toHaveBeenCalledWith(409);
    expect(r.json).toHaveBeenCalledWith({
      message: "That case changed while it was being reopened. Nothing was changed; reload and try again.",
    });
    expect(next).not.toHaveBeenCalled();
  });

  it("says the reopen was not confirmed on a timeout, and claims nothing about the write", async () => {
    // The shape a blocking second writer actually produces on this route: its plain write waits
    // behind the transaction's document lock, the transaction expires, and Prisma closes it -
    // P2028, with no conflict word in the message. Measured on a replica set, every one of the
    // seven write positions ended in that timeout rather than in P2034, so a branch that only
    // answered P2034 would leave the common case reading "the server had a problem".
    const r = res();
    const next = jest.fn();
    prisma.$transaction.mockRejectedValueOnce(
      Object.assign(
        new Error(
          "Transaction already closed: A query cannot be executed on an expired transaction. The timeout for this transaction was 5000 ms, however 6123 ms passed since the start of the transaction.",
        ),
        { code: "P2028" },
      ),
    );

    await reopenCase({ params: { id: "case-1" }, user: { id: "admin-1" }, body: {} } as any, r, next);

    expect(r.status).toHaveBeenCalledWith(409);
    expect(r.json).toHaveBeenCalledWith({
      message:
        "The reopen took too long to confirm. It may or may not have gone through; reload the case and check whether it still shows the decision before trying again.",
    });
    // The distinction is pinned, not commented: a later change that folds this arm into the
    // P2034 sentence reddens here.
    expect(String(r.json.mock.calls[0][0].message)).not.toContain("Nothing was changed");
    expect(next).not.toHaveBeenCalled();
  });

  it("catches a bare TransientTransactionError label, which carries no code at all", async () => {
    // The driver can label a rollback without giving it a code: the label is right for a write
    // conflict and for NoSuchTransaction, and both rolled back. It is a label and not a code, and
    // two arms catch it - the predicate this route calls, `isWriteConflict` in
    // @packages/utils/write-conflict, which lists the label beside P2034, code 112 and codeName
    // WriteConflict, and the route's own `transientLabel` clause at cases.ts:1941-1943. Measured
    // by mutation, not by reading: deleting the route clause alone leaves this file green, because
    // the predicate answers true for the label on its own. So the case pins that the label is
    // caught, not which arm catches it - which is what its title says. The clause stays as a guard
    // for the day the predicate is narrowed.
    const r = res();
    const next = jest.fn();
    prisma.$transaction.mockRejectedValueOnce(
      Object.assign(new Error("Transaction 7 aborted"), { errorLabels: ["TransientTransactionError"] }),
    );

    await reopenCase({ params: { id: "case-1" }, user: { id: "admin-1" }, body: {} } as any, r, next);

    expect(r.status).toHaveBeenCalledWith(409);
    expect(r.json).toHaveBeenCalledWith({
      message: "That case changed while it was being reopened. Nothing was changed; reload and try again.",
    });
    expect(next).not.toHaveBeenCalled();
  });

  it("does not answer the nothing-changed sentence for an abort that cannot say whether it committed", async () => {
    // P2028 has its own arm above, with a sentence that admits the uncertainty. This is the same
    // fact in the driver's other spelling: a message saying the transaction was aborted, no code
    // and no label. It is NOT a write conflict - the commit may have landed - so it must not reach
    // the CASE_MOVED sentence, which says nothing was changed. This case exists because folding
    // the abort into the shared write-conflict predicate would do exactly that, and until now
    // nothing here would have noticed: the predicate's own spec reds, this file stayed green.
    const r = res();
    const next = jest.fn();
    prisma.$transaction.mockRejectedValueOnce(new Error("Transaction 7 has been aborted"));

    await reopenCase({ params: { id: "case-1" }, user: { id: "admin-1" }, body: {} } as any, r, next);

    expect(next).toHaveBeenCalled();
    expect(r.status).not.toHaveBeenCalledWith(409);
    expect(String(r.json.mock.calls[0]?.[0]?.message ?? "")).not.toContain("Nothing was changed");
  });

  it("catches a driver-form conflict, not only a Prisma code", async () => {
    // The predicate is `isWriteConflict`, and its whole point is that the conflict does not always
    // arrive as P2034: a raw command or a future client surfaces code 112 or a codeName. Replacing
    // the helper with `error?.code === "P2034"` would leave every other case in this file green and
    // send these shapes back to next() as a 500, so this case pins the predicate rather than the
    // code.
    const r = res();
    const next = jest.fn();
    prisma.$transaction.mockRejectedValueOnce(
      Object.assign(new Error("Command failed with error 112 (WriteConflict): WriteConflict"), {
        code: 112,
        codeName: "WriteConflict",
      }),
    );

    await reopenCase({ params: { id: "case-1" }, user: { id: "admin-1" }, body: {} } as any, r, next);

    expect(r.status).toHaveBeenCalledWith(409);
    expect(r.json).toHaveBeenCalledWith({
      message: "That case changed while it was being reopened. Nothing was changed; reload and try again.",
    });
    expect(next).not.toHaveBeenCalled();
  });

  it("still reopens when the order carries no refund at all", async () => {
    // A decision that refunded nothing never put a refund on the order, so the
    // queue clear has nothing to match. That miss is not the dangerous one: the
    // reopen proceeds and leaves the order alone.
    prisma.order_cases.findUnique.mockResolvedValue({ ...decidedCashCase, refundStatus: null, decisionAmountMinor: null });
    prisma.__tx.orders.updateMany.mockImplementation(async (arg: any) =>
      arg?.data && "refundStatus" in arg.data ? { count: 0 } : { count: 1 },
    );
    prisma.__tx.orders.findUnique.mockImplementation(async (arg: any) =>
      arg?.select?.refundStatus ? { refundStatus: null } : { refundedMinor: 0 },
    );

    const r = res();
    await reopenCase({ params: { id: "case-1" }, user: { id: "admin-1" }, body: {} } as any, r);

    expect(r.status).toHaveBeenCalledWith(200);
    expect(r.json).toHaveBeenCalledWith({ reopened: true, reservationReleased: true });
    expect(
      prisma.__tx.case_events.create.mock.calls.filter(([arg]: any) => arg?.data?.kind === "reopened"),
    ).toHaveLength(1);
  });

  it("says the order could not be read when the row is not there, rather than that it records nothing", async () => {
    // The one state a figure-carrying sentence would lie in: the release reads no row at all, which
    // used to arrive as "records 0" - a statement about a row that does not exist. The row is
    // soft-deleted in practice, so this is rare; the sentence still has to be true in every state it
    // is shown, and "the order could not be read" is the truth here.
    prisma.__tx.orders.findUnique.mockImplementation(async (arg: any) =>
      arg?.select?.refundSettledMinor
        ? null
        : arg?.select?.refundStatus
          ? { refundStatus: null }
          : { refundedMinor: 0 },
    );
    const r = res();
    await reopenCase({ params: { id: "case-1" }, user: { id: "admin-1" }, body: {} } as any, r);

    expect(r.status).toHaveBeenCalledWith(409);
    const said = String(r.json.mock.calls[0][0].message);
    expect(said).toMatch(/could not be read/);
    // And no figure at all: naming zero would be the false statement this arm exists to avoid.
    expect(said).not.toMatch(/records \d/);
    expect(said).not.toMatch(/minor units/);
    expect(prisma.__tx.order_cases.updateMany).not.toHaveBeenCalled();
  });

  it("does not reopen when the reservation cannot be released", async () => {
    // The hold is not there to take back - a settlement recorded elsewhere, or a
    // release that already ran. Reopening anyway would clear the case's refundStatus
    // while the order still counted the amount, and the next reopen of that case
    // would be refused for money that never left, with no route able to take the
    // hold off. So the reopen fails closed and says what stopped it.
    prisma.__tx.orders.findUnique.mockResolvedValue({ refundedMinor: 0 });
    const r = res();
    await reopenCase({ params: { id: "case-1" }, user: { id: "admin-1" }, body: {} } as any, r);

    const reservationWrites = prisma.__tx.orders.updateMany.mock.calls.filter(
      ([arg]: any) => "refundedMinor" in (arg?.data ?? {})
    );
    expect(reservationWrites).toHaveLength(0);
    expect(r.status).toHaveBeenCalledWith(409);
    // The sentence names both figures and the direction. It used to say the order "still counts
    // the 3000 minor units this case was holding", which is false in exactly the state it is shown
    // in - the release refuses only when the order records LESS than it was asked to take off - so
    // an admin read a claim that the hold was still there and had no way to see what the row held.
    const said = String(r.json.mock.calls[0][0].message);
    // Currency, not minor units: the admin's screen formats every other figure, so a raw figure here
    // reads a hundred times too large to anyone glancing at it.
    expect(said).toContain("0.00 EGP");
    expect(said).toContain("30.00 EGP");
    expect(said).not.toMatch(/minor units/);
    expect(said).toMatch(/less than/);
    expect(said).not.toMatch(/still counts/);
    // Nothing of the reopen stands: no reopened event, and no case write.
    expect(
      prisma.__tx.case_events.create.mock.calls.filter(([arg]: any) => arg?.data?.kind === "reopened"),
    ).toHaveLength(0);
    expect(prisma.__tx.order_cases.updateMany).not.toHaveBeenCalled();
  });
});

describe("the order of the reopen's two nets", () => {
  // The take-back loop below the balance read also refuses an unreadable amount, but the balance read
  // walks the same rows first and refuses there, so reverting the take-back's guard leaves this case
  // green. What this case measures is therefore the ORDER: the reopen stops at the balance read and
  // never reaches the take-back. That ordering is what makes the take-back a second net rather than a
  // dead one - a later reorder would make it live with nothing watching.
  it("refuses at the balance read, before the take-back is reached", async () => {
    // The wallet block is entered only for an order that names its shop; without it the reopen
    // never asks the question this case is about.
    prisma.__tx.orders.findUnique.mockResolvedValueOnce({
      refundedMinor: 30_00,
      refundStatus: "manual_pending",
      shopId: "shop_1",
    });
    (readShopLedgerWithGaps as jest.Mock).mockResolvedValueOnce({
      rows: [
        {
          orderId: "order-1",
          entryType: "sale_earning",
          direction: "credit",
          availableAt: new Date("2026-12-01T00:00:00Z"),
        },
      ],
      gap: { count: 0, ids: [] },
    });
    const r = res();
    const next = jest.fn();

    await reopenCase(
      { params: { id: "case-1" }, user: { id: "admin-1" }, body: {} } as any,
      r,
      next,
    );

    const handed = next.mock.calls[0]?.[0] ?? null;
    expect(handed).toBeInstanceOf(WalletFiguresUnreadable);
    // The detail names the balance's own reader, which is the net that fires. Asserted as what it is:
    // a claim about which net refuses first, not about the take-back's guard.
    expect(handed.detail).toContain("walletBalanceOf");
    // Nothing was written: the reopen did not go through on a take-back built from a row nobody read.
    expect(prisma.__tx.orders.updateMany).not.toHaveBeenCalled();
  });
});
