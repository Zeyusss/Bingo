// Row 1184: a keep-the-money decision whose completion is refused leaves the order in
// pending_payment with the money kept and nobody holding it. The case event recorded why,
// on the case, where no queue reads it: the abandonment sweep moves the order on and the
// refund sweep pays the seller nothing, unless the intent reads succeeded, in which case
// the first sweep skips it for good and it sits there forever.
//
// So the refusal stamps the order for reconciliation in the same swallow as the note. These
// cases are the stamp: that every refusing arm writes one, that it never touches status,
// that it cannot overwrite a stamp already there, and the two arms that must not stamp at
// all.
jest.mock("@packages/libs/prisma", () => {
  const prisma: any = {
    orders: { findUnique: jest.fn(), updateMany: jest.fn() },
    users: { findUnique: jest.fn() },
    case_events: { create: jest.fn() },
  };
  return { __esModule: true, default: prisma };
});
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { set: jest.fn(), del: jest.fn(), eval: jest.fn() },
}));
jest.mock("../../apps/order-service/src/utils/payment-capture", () => ({
  captureStateAtProvider: jest.fn(),
}));
const completeOrders = jest.fn();
jest.mock("../../apps/order-service/src/controllers/order/shared", () => ({
  stripe: { paymentIntents: { retrieve: jest.fn() }, refunds: { list: jest.fn() } },
  logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() },
  completeOrders: (...args: any[]) => completeOrders(...args),
}));

import prisma from "@packages/libs/prisma";
import { COMPLETION_REFUSED_RECONCILIATION_REASON } from "@packages/utils/reconciliation-reason";
import { unset } from "@packages/libs/mongo/unset";
import { captureStateAtProvider } from "../../apps/order-service/src/utils/payment-capture";
import { completeTheOrderTheCaseKept } from "../../apps/order-service/src/utils/case-decision";

const db = prisma as any;
const capture = captureStateAtProvider as jest.Mock;
const NOW = new Date("2026-12-08T12:00:00.000Z");

const order = (over: Record<string, any> = {}) => ({
  id: "order-1",
  status: "pending_payment",
  userId: "buyer-1",
  paymentIntentId: "pi_1",
  paymentMethod: "Credit Card",
  total: 450,
  ...over,
});

// The buyer is set in beforeEach, not here: one arm's whole point is that the buyer is gone,
// and a helper that re-stated the buyer would quietly complete that arm instead.
const run = async (row: Record<string, any> | null = order()) => {
  db.orders.findUnique.mockResolvedValue(row);
  db.case_events.create.mockResolvedValue({});
  await completeTheOrderTheCaseKept({ orderId: "order-1", caseId: "case-1", now: NOW });
};

// The stamp writes, told apart from any other write to the order by what they set.
const stampWrites = () =>
  db.orders.updateMany.mock.calls.filter(
    (call: any[]) => call[0]?.data?.reconciliationReason === COMPLETION_REFUSED_RECONCILIATION_REASON,
  );
const statusWrites = () =>
  db.orders.updateMany.mock.calls.filter((call: any[]) => call[0]?.data?.status !== undefined);
const notes = () => db.case_events.create.mock.calls.map((c: any[]) => String(c[0]?.data?.note ?? ""));

beforeEach(() => {
  jest.clearAllMocks();
  completeOrders.mockResolvedValue([{ id: "order-1" }]);
  db.orders.updateMany.mockResolvedValue({ count: 1 });
  db.users.findUnique.mockResolvedValue({ id: "buyer-1", name: "Buyer", email: "b@example.com" });
});

describe("a refused completion stamps the order for a person", () => {
  it("stamps on every arm that refuses, in a compare-and-set that cannot touch status", async () => {
    // Each arm is its own row, and each one must leave a stamp: an arm that recorded its
    // refusal on the case only is the state this row exists to end.
    const arms: Array<{ name: string; row: Record<string, any>; capture: string }> = [
      { name: "no payment intent", row: order({ paymentIntentId: null }), capture: "captured" },
      { name: "provider says nothing was taken", row: order(), capture: "not-captured" },
      { name: "provider could not be read", row: order(), capture: "unknown" },
      { name: "rail with no capture check", row: order({ paymentMethod: "paymob" }), capture: "not-supported" },
      { name: "no buyer on the order", row: order({ userId: null }), capture: "captured" },
      { name: "buyer's account is gone", row: order(), capture: "captured" },
      { name: "already abandoned", row: order({ status: "abandoned" }), capture: "captured" },
    ];

    for (const arm of arms) {
      jest.clearAllMocks();
      db.orders.updateMany.mockResolvedValue({ count: 1 });
      db.case_events.create.mockResolvedValue({});
      capture.mockResolvedValue(arm.capture);
      db.users.findUnique.mockResolvedValue(
        arm.name === "buyer's account is gone"
          ? null
          : { id: "buyer-1", name: "Buyer", email: "b@example.com" },
      );

      await run(arm.row);

      expect([arm.name, stampWrites().length]).toEqual([arm.name, 1]);
      const write = stampWrites()[0][0];
      // The status just read, and only that status: an order that moved between the read
      // and the stamp matches nothing and keeps its own state.
      expect([arm.name, write.where.status]).toEqual([arm.name, arm.row.status]);
      expect([arm.name, write.where.id]).toEqual([arm.name, "order-1"]);
      // Not stamped already. The clause is the shared one, so an order written without the
      // column is matched as well as one written with null.
      expect([arm.name, write.where.AND]).toEqual([arm.name, [unset("needsReconciliationAt")]]);
      expect([arm.name, write.data]).toEqual([
        arm.name,
        {
          needsReconciliationAt: NOW,
          reconciliationReason: COMPLETION_REFUSED_RECONCILIATION_REASON,
          // Row 1189: written in the same update as the sentence.
          reconciliationKind: "completion_refused",
        },
      ]);
      // The status is not in the write at all: the order stays where the sweeps and the
      // queue can see it as it was read.
      expect([arm.name, statusWrites().length]).toEqual([arm.name, 0]);
      // And the case still carries why this attempt did not complete.
      expect([arm.name, notes().length]).toEqual([arm.name, 1]);
    }
  });

  it("writes no stamp when the order is gone", async () => {
    capture.mockResolvedValue("captured");
    await run(null);

    expect(stampWrites()).toEqual([]);
    expect(db.orders.updateMany).not.toHaveBeenCalled();
    expect(notes()[0]).toContain("no longer exists");
  });

  it("writes no stamp when another path already completed the order", async () => {
    capture.mockResolvedValue("captured");
    await run(order({ status: "Paid" }));

    expect(stampWrites()).toEqual([]);
    expect(db.case_events.create).not.toHaveBeenCalled();
    expect(completeOrders).not.toHaveBeenCalled();
  });

  it("does not stamp a status the clear action cannot complete from", async () => {
    capture.mockResolvedValue("captured");
    await run(order({ status: "Cancelled" }));

    // The refusal is recorded, and the order is left alone: the queue would offer an action
    // the clearer refuses on this status, which is what the shared list prevents.
    expect(notes()[0]).toContain("is Cancelled");
    expect(stampWrites()).toEqual([]);
  });

  it("stamps an exception out of the completion, which leaves the order exactly as it was", async () => {
    capture.mockResolvedValue("captured");
    completeOrders.mockRejectedValue(new Error("transaction aborted"));
    await run();

    expect(stampWrites()).toHaveLength(1);
    expect(stampWrites()[0][0].where.status).toBe("pending_payment");
    expect(notes()[0]).toContain("transaction aborted");
  });

  it("does not turn a committed decision into an error when the stamp itself fails", async () => {
    capture.mockResolvedValue("not-captured");
    db.orders.updateMany.mockRejectedValue(new Error("write conflict"));

    await expect(run()).resolves.toBeUndefined();
    // The case event is still written: it was written before the stamp, and the decision it
    // describes is already committed.
    expect(notes()[0]).toContain("never taken");
  });

  it("does not overwrite a stamp another writer already put on the order", async () => {
    capture.mockResolvedValue("unknown");
    // The compare-and-set matched nothing, which is what an existing stamp looks like.
    db.orders.updateMany.mockResolvedValue({ count: 0 });

    await expect(run()).resolves.toBeUndefined();
    // The write still carried the guard that made it a no-op, and nothing else ran.
    expect(stampWrites()).toHaveLength(1);
    expect(stampWrites()[0][0].where.AND).toEqual([unset("needsReconciliationAt")]);
    expect(completeOrders).not.toHaveBeenCalled();
  });
});
