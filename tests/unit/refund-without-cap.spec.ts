// A refund with no recorded amount is refused, and the refusal leaves a record a person sees.
//
// `refundStillOwedMinor` answers a capless row with total minus settled, and on a row where no
// cap was ever written that is a figure with no basis on the record - the fallback its own
// comment calls out, which is why no seller surface prints it. The payout path took it anyway:
// on a 500.00 order with nothing settled the seller was told the amount was not recorded while
// the path that sends money held the whole order value as the figure. The side with no record
// behind it was the side that pays.
//
// Two halves, and both are asserted here because either alone is a different defect. The payout
// refuses - the provider is never called, the row goes to a person. And the refusal writes
// exactly one reconciliation record naming the missing amount, because a refusal with nobody
// watching turns an overpayment into an unpaid seller who cannot find out why.
jest.mock("node-cron", () => ({
  __esModule: true,
  default: { schedule: jest.fn(() => ({ stop: jest.fn(), start: jest.fn() })) },
}));

const recordReconciliation = jest.fn(async (input: any) => ({ ...input }));
jest.mock("../../apps/order-service/src/utils/reconciliation-queue", () => ({
  recordReconciliation: (input: any) => recordReconciliation(input),
}));

jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));

import { settlePendingRefund } from "../../apps/order-service/src/utils/settle-pending-refund";

/** A cancelled order whose refund is queued with nothing recorded as owed. */
const capless = (over: Record<string, unknown> = {}) => ({
  id: "order-1",
  orderNumber: "ORD-1042",
  userId: "user-1",
  paymentMethod: "Credit Card",
  paymentIntentId: "pi_1",
  total: 500,
  updatedAt: new Date("2026-12-10T10:00:00Z"),
  refundStatus: "pending",
  refundAttempts: null,
  refundLastAttemptAt: null,
  // The reservation the cancel path writes, and no cap: this is the shape the row is in.
  refundedMinor: 500_00,
  refundOwedMinor: null,
  refundSettledMinor: null,
  refundSettledBaseMinor: null,
  ...over,
});

const makeDeps = (overrides: Record<string, unknown> = {}) => {
  const state = { status: "pending" };
  const prisma: any = {
    orders: {
      updateMany: jest.fn(async (args: any) => {
        // The conditional write the real code depends on: only a row still in a refund state
        // moves, so a second pass over the same order decides nothing.
        if (!["pending", "unverified"].includes(state.status)) return { count: 0 };
        if (args?.data?.refundStatus) state.status = String(args.data.refundStatus);
        return { count: 1 };
      }),
      update: jest.fn(async () => ({})),
      findFirst: jest.fn(async () => null),
      // The settled path re-reads the row after the write to build the marker, so the fake
      // has to be able to hand it back rather than only accept writes.
      findUnique: jest.fn(async () => ({
        id: "order-1",
        total: 500,
        paymentMethod: "Credit Card",
        paymentIntentId: "pi_1",
        refundStatus: state.status,
        refundedMinor: 500_00,
        refundSettledMinor: 500_00,
        refundSettledBaseMinor: 0,
        refundSettledAt: new Date("2026-12-10T10:00:00Z"),
        refundSettledIds: [],
        refundFailedIds: [],
        stateVersion: 7,
      })),
    },
    notifications: { create: jest.fn(async () => ({})) },
    users: { findFirst: jest.fn(async () => ({ id: "admin-1" })) },
    order_events: { findMany: jest.fn(async () => []), findUnique: async () => null, create: async () => ({}) },
  };
  prisma.$transaction = jest.fn(async (fn: any) => fn(prisma));
  return {
    state,
    deps: {
      prisma,
      refundAlreadyIssued: jest.fn(async () => "not-issued" as const),
      refundStateAtProvider: jest.fn(async () => ({ state: "none" as const, refundIds: [] })),
      processRefund: jest.fn(async () => ({ refunded: true, message: "Stripe refund issued successfully." })),
      logger: { info: jest.fn(), warning: jest.fn(), error: jest.fn() },
      ...overrides,
    } as any,
  };
};

beforeEach(() => recordReconciliation.mockClear());

it("refuses to pay a refund with no recorded amount, and never calls the provider", async () => {
  const { deps } = makeDeps();

  const result = await settlePendingRefund(capless() as any, deps);

  expect(result.state).toBe("manual");
  expect(deps.processRefund).not.toHaveBeenCalled();
  // The row leaves the retry loop for a person, with the reason on it.
  const write = deps.prisma.orders.updateMany.mock.calls[0][0];
  expect(write.data.refundStatus).toBe("manual");
  expect(write.data.refundNote).toContain("No refund amount was ever recorded");
});

it("writes one record naming the missing amount, so a person is sent to it", async () => {
  const { deps } = makeDeps();

  await settlePendingRefund(capless() as any, deps);

  expect(recordReconciliation).toHaveBeenCalledTimes(1);
  const record = recordReconciliation.mock.calls[0][0];
  expect(record.kind).toBe("refund-without-cap");
  expect(record.eventId).toBe("settle-pending-refund:no-cap:order-1");
  expect(record.orderIds).toEqual(["order-1"]);
  expect(record.reason).toContain("no refund amount was recorded");
  // No figure: the whole point is that the row does not carry one, and writing total minus
  // settled here would put the inferred number back into the record a person reads.
  expect(record.amountMinor).toBeNull();
});

it("tells the admin and the buyer rather than refusing silently", async () => {
  const { deps } = makeDeps();

  await settlePendingRefund(capless() as any, deps);

  const titles = deps.prisma.notifications.create.mock.calls.map((call: any[]) => call[0].data.title);
  expect(titles).toContain("Cancelled order: refund with no recorded amount - refused, needs a person");
  // The buyer's promise is true here - the money was collected, a refund is owed, and a person
  // has been told - so the buyer is told rather than left with a row that never moves.
  expect(titles).toContain("We still owe you this refund");
  expect(deps.logger.error).toHaveBeenCalledWith(expect.stringContaining("no recorded amount"));
});

it("keys the record on the order, so a redelivery does not duplicate it", async () => {
  const { deps, state } = makeDeps();

  await settlePendingRefund(capless() as any, deps);
  // The second pass finds the row already moved, decides nothing, and must not write a second
  // record: the key is what makes that true, and a key is exactly what a later edit changes.
  state.status = "manual";
  const second = await settlePendingRefund(capless() as any, deps);

  expect(second.state).toBe("skipped");
  expect(recordReconciliation).toHaveBeenCalledTimes(1);
});

it("does not refuse a row that carries a recorded amount", async () => {
  // The refusal is about the missing amount, not about refunds. This case asserts the branch
  // did not fire rather than where the capped row ends up: the sweep's own later branches are
  // other files' subject, and asserting them here would make this case about two things.
  const { deps } = makeDeps();

  await settlePendingRefund(capless({ refundOwedMinor: 500_00 }) as any, deps);

  expect(recordReconciliation).not.toHaveBeenCalled();
  const notes = deps.prisma.orders.updateMany.mock.calls.map((call: any[]) => String(call[0]?.data?.refundNote ?? ""));
  expect(notes.some((note: string) => note.includes("No refund amount was ever recorded"))).toBe(false);
});

it("does not refuse a row whose cap is a recorded zero", async () => {
  // The cancel path writes 0 when the whole order was already committed. That is a fact on the
  // record rather than a missing one, and total minus settled is then the record's own answer -
  // the cap says what was promised and the settled figure says what has not gone back. This is
  // the case that keeps "absent" from quietly meaning "zero", and it is the one five existing
  // cases in hand-settle-double-pay would have caught if it had not been written here first.
  const { deps } = makeDeps();

  await settlePendingRefund(capless({ refundOwedMinor: 0, refundSettledMinor: null }) as any, deps);

  expect(recordReconciliation).not.toHaveBeenCalled();
  const notes = deps.prisma.orders.updateMany.mock.calls.map((call: any[]) => String(call[0]?.data?.refundNote ?? ""));
  expect(notes.some((note: string) => note.includes("No refund amount was ever recorded"))).toBe(false);
});
