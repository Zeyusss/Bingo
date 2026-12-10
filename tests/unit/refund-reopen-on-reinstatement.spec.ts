// The one place a webhook puts a refund decision back on the table.
//
// A case decides the buyer gets their money back, the drain cannot carry it out because the
// bank has taken the payment, and the obligation is stamped drained having found nothing to
// do. `charge.dispute.funds_reinstated` then takes the loss off the order. These cases hold
// the re-open to being exactly that narrow: the rows this event cleared, an obligation that
// was drained having found nothing, and no money moved by anything but the drain.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));
jest.mock("../../apps/order-service/src/utils/refund-obligations", () => ({
  ...jest.requireActual("../../apps/order-service/src/utils/refund-obligations"),
  drainRefundObligationBySession: jest.fn(),
}));

import { readFileSync } from "fs";
import { join } from "path";
import { drainRefundObligationBySession } from "../../apps/order-service/src/utils/refund-obligations";
import {
  REOPENABLE_DRAIN_OUTCOMES,
  REOPEN_REASON,
  reopenRefundsDrainedByLoss,
} from "../../apps/order-service/src/utils/refund-reopen-on-reinstatement";

const drain = drainRefundObligationBySession as unknown as jest.Mock;

type Obligation = {
  id: string;
  sessionId: string;
  status: string;
  drainOutcome: string | null;
  amountMinor: number;
  reopenedByEventId?: string | null;
};

/**
 * A store whose obligation is a real object: the second call in the idempotency case has to
 * see what the first one wrote, or it would be testing the fake's memory rather than the
 * rule.
 */
const makeDb = (obligation: Obligation | null) => {
  const writes: any[] = [];
  const tx = {
    refund_obligations: {
      updateMany: async (args: any) => {
        writes.push(args);
        if (!obligation) return { count: 0 };
        if (obligation.status !== args.where.status) return { count: 0 };
        if ((obligation.drainOutcome ?? null) !== (args.where.drainOutcome ?? null)) return { count: 0 };
        obligation.status = args.data.status;
        obligation.drainOutcome = args.data.drainOutcome;
        obligation.reopenedByEventId = args.data.reopenedByEventId;
        return { count: 1 };
      },
    },
  };
  const db = {
    refund_obligations: { findUnique: async () => obligation },
    $transaction: async (fn: any) => fn(tx),
  };
  return { db, writes };
};

const obligation = (over: Partial<Obligation> = {}): Obligation => ({
  id: "ob_1",
  sessionId: "cs_1",
  status: "drained",
  drainOutcome: "nothing_owed",
  amountMinor: 25000,
  ...over,
});

const log = { warning: jest.fn(), error: jest.fn() };

beforeEach(() => {
  jest.clearAllMocks();
  drain.mockResolvedValue({ outcome: "drained", sessionId: "cs_1" });
});

it("re-opens the obligation the loss blocked, and the drain queues the refund", async () => {
  const row = obligation();
  const { db, writes } = makeDb(row);

  const result = await reopenRefundsDrainedByLoss({
    db,
    paymentIntentId: "pi_1",
    disputeId: "dp_1",
    eventId: "evt_reinstated_1",
    orders: [{ id: "o1", sessionId: "cs_1" }],
    now: new Date("2026-12-10T03:00:00Z"),
    log,
  });

  expect(result.reopened).toEqual([
    { sessionId: "cs_1", obligationId: "ob_1", orderIds: ["o1"], amountMinor: 25000, outcome: "drained" },
  ]);
  // The row says why it is held again, and which event did it: a person reading it later must
  // not have to infer that a webhook put the money back.
  expect(writes[0].data).toEqual(
    expect.objectContaining({
      status: "held",
      drainOutcome: null,
      drainedAt: null,
      drainedByCaseId: null,
      reopenedByEventId: "evt_reinstated_1",
      reopenReason: REOPEN_REASON,
    }),
  );
  expect(writes[0].data.reopenedAt).toBeInstanceOf(Date);
  // The drain is what moves the money, called once, in the same transaction as the re-open.
  expect(drain).toHaveBeenCalledTimes(1);
  expect(drain).toHaveBeenCalledWith(expect.anything(), { sessionId: "cs_1", now: expect.any(Date) });
  // And it is visible without anyone going looking.
  const line = String(log.warning.mock.calls[0]?.[0] ?? "");
  expect(line).toContain("orders o1");
  expect(line).toContain("250.00 EGP");
  expect(line).toContain("evt_reinstated_1");
  expect(line).toContain("drain answered drained");
});

it("pays once when the same reinstatement is delivered twice", async () => {
  const row = obligation();
  const { db } = makeDb(row);
  const input = {
    db,
    paymentIntentId: "pi_1",
    disputeId: "dp_1",
    eventId: "evt_reinstated_1",
    orders: [{ id: "o1", sessionId: "cs_1" }],
    log,
  };

  // The drain stamps the row with what it did, which is what a second delivery meets.
  drain.mockImplementation(async () => {
    row.status = "drained";
    row.drainOutcome = "drained";
    return { outcome: "drained" };
  });

  const first = await reopenRefundsDrainedByLoss(input);
  const second = await reopenRefundsDrainedByLoss(input);

  expect(first.reopened).toHaveLength(1);
  // The second delivery finds a row the drain has already stamped with what it did, so it is
  // not the state this may re-open, and the money moves once.
  expect(second.reopened).toEqual([]);
  expect(second.skipped).toEqual([
    { sessionId: "cs_1", reason: "drain outcome drained is not one the loss blocked" },
  ]);
  expect(drain).toHaveBeenCalledTimes(1);
});

it("does not re-open an obligation that was never drained", async () => {
  // A held row is already in front of its case. Re-draining it here would spend a decision
  // that is still pending, which is not this event's to spend.
  const { db, writes } = makeDb(obligation({ status: "held", drainOutcome: null }));

  const result = await reopenRefundsDrainedByLoss({
    db,
    paymentIntentId: "pi_1",
    disputeId: "dp_1",
    eventId: "evt_1",
    orders: [{ id: "o1", sessionId: "cs_1" }],
    log,
  });

  expect(result.reopened).toEqual([]);
  expect(result.skipped).toEqual([{ sessionId: "cs_1", reason: "obligation is held, not drained" }]);
  expect(writes).toEqual([]);
  expect(drain).not.toHaveBeenCalled();
});

it("fails closed on a drain outcome the loss did not cause", async () => {
  // "drained" means the money moved; an outcome nobody has classified is a fact this file
  // must not read as "the loss blocked it". The allow-list is the guard, so it is asserted.
  expect([...REOPENABLE_DRAIN_OUTCOMES]).toEqual(["nothing_owed"]);

  for (const outcome of ["drained", "partial", null]) {
    jest.clearAllMocks();
    drain.mockResolvedValue({ outcome: "drained" });
    const { db, writes } = makeDb(obligation({ drainOutcome: outcome }));

    const result = await reopenRefundsDrainedByLoss({
      db,
      paymentIntentId: "pi_1",
      disputeId: "dp_1",
      eventId: "evt_1",
      orders: [{ id: "o1", sessionId: "cs_1" }],
      log,
    });

    expect(result.reopened).toEqual([]);
    expect(writes).toEqual([]);
    expect(drain).not.toHaveBeenCalled();
  }
});

it("leaves the other sessions alone when one fails, and tells the caller", async () => {
  // A failure is not swallowed: the caller's redelivery is the repair, and the re-open is
  // idempotent on the obligation's own state.
  const good = obligation({ id: "ob_good", sessionId: "cs_good" });
  const db = {
    refund_obligations: {
      findUnique: async ({ where }: any) => (where.sessionId === "cs_good" ? good : obligation({ id: "ob_bad", sessionId: "cs_bad" })),
    },
    $transaction: async (fn: any) =>
      fn({
        refund_obligations: {
          updateMany: async () => ({ count: 1 }),
        },
      }),
  };
  drain.mockImplementation(async (_tx: any, input: any) => {
    if (input.sessionId === "cs_bad") throw new Error("WriteConflict");
    return { outcome: "drained" };
  });

  await expect(
    reopenRefundsDrainedByLoss({
      db,
      paymentIntentId: "pi_1",
      disputeId: "dp_1",
      eventId: "evt_1",
      orders: [
        { id: "o_bad", sessionId: "cs_bad" },
        { id: "o_good", sessionId: "cs_good" },
      ],
      log,
    }),
  ).rejects.toThrow(/refund re-open failed for cs_bad: WriteConflict/);

  // The good session still re-opened and still logged its line.
  expect(drain).toHaveBeenCalledTimes(2);
  expect(log.warning.mock.calls.map((call: any[]) => String(call[0])).join("\n")).toContain("orders o_good");
  expect(log.error).toHaveBeenCalledWith(expect.stringContaining("could not re-open the refund for session cs_bad"));
});

describe("the handler's side of the wiring", () => {
  const source = readFileSync(
    join(__dirname, "../../apps/order-service/src/controllers/order/orders.ts"),
    "utf8",
  );

  it("reads the rows before the clear and re-opens only on the won branch", () => {
    const readAt = source.indexOf("const clearedByWin = won");
    const clearAt = source.indexOf('data: { refundStatus: won ? null : "disputed"');
    const callAt = source.indexOf("await reopenRefundsDrainedByLoss({");
    expect(readAt).toBeGreaterThan(-1);
    expect(clearAt).toBeGreaterThan(readAt);
    // After the clear, because the re-open is about rows this event has already unblocked.
    expect(callAt).toBeGreaterThan(clearAt);
    expect(source).toContain("if (won && clearedByWin.length) {");
  });
});
