import { asTransactionHandle } from "../helpers/interactive-transaction-fixture";

// The cancellation's refund note must not claim where the money is.
//
// Live, on ORD-9302603, the admin refunds queue printed two sentences on one row: its own
// "Whether the payment provider already sent this refund is not known from the order. Check it at
// the provider before recording a payout here." and, directly underneath, the note this write left
// behind - "The buyer cancelled: the refund is with the payment provider and has not settled yet."
// The second asserts as fact exactly what the first says cannot be read, and the row's own data
// agreed with the first: the cancel's refund attempt answered "no-provider", so the provider never
// had it.
//
// The note is written before any attempt runs, so it cannot know what the provider will do either.
// These cases pin that it says what it knows - who ended the order, that a person is owed the money
// - and leaves the provider's state unsaid.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {
    order_cases: { aggregateRaw: jest.fn(async () => []), findMany: jest.fn().mockResolvedValue([]) },
    ledger_entries: { findFirst: jest.fn().mockResolvedValue(null) },} }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

import { cancelOrderClaim } from "../../apps/order-service/src/utils/order-cancel";
import { refundReason, type RefundQueueRow } from "../../apps/admin-ui/src/utils/refund-queue";

// A paid card order with nothing decided about its refund: the arm that writes the note.
const paidOrder = {
  id: "order-1",
  status: "Paid",
  stateVersion: 1,
  deliveryStatus: "Ordered",
  refundedMinor: 0,
  total: 300,
  paymentMethod: "Card",
};

const noteWrittenFor = async (options: Record<string, any>, order: Record<string, any> = paidOrder) => {
  const calls: any[] = [];
  const tx = asTransactionHandle({
    $runCommandRaw: require("../helpers/raw-command").rawCommandDouble({ "66f1a2b3c4d5e6f708091234": 1, "order-1": 1 }),
    order_events: {
      findMany: jest.fn(async () => []),
      findUnique: jest.fn().mockResolvedValue(null),
      create: jest.fn(async (args: any) => args?.data ?? {}),
    },
    orders: {
      updateMany: async (args: any) => {
        calls.push(args);
        return { count: 1 };
      },
      findUnique: jest.fn(async () => ({ stateVersion: 1 })),
    },
    order_cases: { aggregateRaw: jest.fn(async () => []), findMany: jest.fn().mockResolvedValue([]) },
    ledger_entries: { findFirst: jest.fn().mockResolvedValue(null) },
  });
  const result = await cancelOrderClaim(tx as any, order as any, [], {
    unitsAlreadyReturned: true,
    ...options,
  } as any);
  expect(result).toBeTruthy();
  expect(calls).toHaveLength(1);
  return calls[0]?.data?.refundNote as string;
};

describe("the cancellation's refund note (ORD-9302603)", () => {
  it("says the buyer cancelled and that the provider's state is not recorded, and stops there", async () => {
    const note = await noteWrittenFor({});

    expect(note).toBe(
      "The buyer cancelled: the refund needs a person. Whether the payment provider has already sent it is not recorded here.",
    );
    // The sentence that contradicted the queue's own line, gone.
    expect(note).not.toContain("is with the payment provider");
    expect(note).not.toContain("has not settled yet");
  });

  it("keeps the operator's reason and makes the same non-claim on the operator arm", async () => {
    const note = await noteWrittenFor({ asAdmin: true, operatorReason: "Buyer asked twice" });

    expect(note).toBe(
      "An operator cancelled this order: Buyer asked twice. The refund needs a person. Whether the payment provider has already sent it is not recorded here.",
    );
    expect(note).not.toContain("is with the payment provider");
  });

  it("leaves the cash arm's own sentence alone", async () => {
    // Cash never had the problem: nothing was sent through the platform, so the sentence says
    // what happened rather than guessing at a provider.
    const note = await noteWrittenFor({}, { ...paidOrder, paymentMethod: "Cash on Delivery" });

    expect(note).toBe("The buyer paid in cash, so a person has to hand the cash back and record it.");
  });

  it("agrees with the queue's own sentence on the row that reaches it a day later", async () => {
    // settle-pending-refund prefixes the row's note when it could not confirm the refund for more
    // than a day, which is the shape the live row had. The composed detail has to say the same
    // thing as the queue's line above it: the provider's state is unknown.
    //
    // The queue's line is read from the queue, not retyped here. A copy of the sentence in this
    // spec compares the spec to itself: the reviewer replaced the real sentence with the confident
    // claim the cut exists to remove and every case stayed green. This one calls the function the
    // screen calls, so the words under test are the words that ship.
    const note = await noteWrittenFor({});
    const detail = `The refund could not be confirmed for more than a day. ${note}`;
    // The row as the queue sends it for this shape: a cancelled card order whose refund the sweep
    // could not confirm, parked so a person confirms it at the provider first. Typed as the queue's
    // own row, so the call is checked against the type the screen passes rather than cast past it.
    const queueRow: RefundQueueRow = {
      id: "66f1a2b3c4d5e6f708091234",
      orderNumber: "ORD-9302603",
      status: "Cancelled",
      paymentMethod: "Credit Card",
      total: 300,
      refundStatus: "unverified",
      refundOwedMinor: 30000,
      settleKind: "confirm_provider_first",
      canSettle: true,
    };
    const queueLine = refundReason(queueRow);

    // The row's own line is the one that says the provider's state cannot be read, and the note
    // underneath it must not contradict it.
    expect(queueLine).toContain("not known from the order");
    expect(detail).toContain("not recorded here");
    for (const claim of ["is with the payment provider", "has not settled yet"]) {
      expect(queueLine).not.toContain(claim);
      expect(detail).not.toContain(claim);
    }
  });
});
