import { asTransactionHandle, asTransactionClient } from "../helpers/interactive-transaction-fixture";

// The cancellation claim's shared arms are an invariant, not a default.
//
// `cancelOrderClaim` cancels an order on behalf of four doors: the buyer's route, the
// admin's route, the dispute decision and the expiry decision. Three questions are the
// same for all of them - the row has not moved to another delivery step, no refund
// decision is recorded on it, and the chargeback-loss shape is the one the caller read -
// and they used to be a fallback: the option was called `guard` and its value REPLACED
// them. The expiry door passed one, so it cancelled with no `refundStateAllowsCancelWhere()` at
// all, and a row carrying a refund decision went to Cancelled.
//
// These cases are on the helper rather than on a door, because the trap was the helper's
// shape: any caller written tomorrow reads `extraGuard` as "one more condition", and the
// case below is what fails if that ever stops being true.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {
    order_cases: { aggregateRaw: jest.fn(async () => []), findMany: jest.fn().mockResolvedValue([]) },
    ledger_entries: { findFirst: jest.fn().mockResolvedValue(null) },} }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

import { cancelOrderClaim, cancelSafetyArms } from "../../apps/order-service/src/utils/order-cancel";
import { refundStateAllowsCancelWhere } from "../../packages/utils/cancel-refusal";

const order = {
  id: "order-1",
  status: "pending_payment",
  stateVersion: 1,
  deliveryStatus: "Ordered",
  refundedMinor: 0,
  total: 300,
  paymentMethod: "Card",
};

const claimWith = async (options: Record<string, any>) => {
  const calls: any[] = [];
  const tx = asTransactionClient(asTransactionHandle({
    $runCommandRaw: require("../helpers/raw-command").rawCommandDouble({ "order-1": 1 }),
    order_events: { findMany: jest.fn(async () => []), findUnique: jest.fn().mockResolvedValue(null), create: jest.fn(async (args: any) => args?.data ?? {}) },
    orders: {
      updateMany: async (args: any) => {
        calls.push(args);
        return { count: 1 };
      },
      findUnique: jest.fn(async () => ({ stateVersion: 1 })),
    },

  order_cases: { aggregateRaw: jest.fn(async () => []), findMany: jest.fn().mockResolvedValue([]) },
  ledger_entries: { findFirst: jest.fn().mockResolvedValue(null) },}));
  const result = await cancelOrderClaim(tx, order as any, [], {
    unitsAlreadyReturned: true,
    ...options,
  } as any);
  return { result, where: calls[0]?.where, calls };
};

// What the shared arms look like on this order: the delivery step it was read at, no
// refund decision, and no chargeback loss.
const sharedArms = cancelSafetyArms(order as any);

describe("the cancellation claim's shared arms", () => {
  it("carries them when the caller passes nothing of its own", async () => {
    const { where } = await claimWith({});

    expect(where.AND).toEqual(sharedArms);
    expect(where.AND).toContainEqual(refundStateAllowsCancelWhere());
  });

  it("adds a caller's own condition to the shared arms instead of swapping them out", async () => {
    const extraGuard = [{ needsReconciliationAt: { not: null } }];
    const { where } = await claimWith({ extraGuard });

    // The caller's arm is there...
    expect(where.AND).toContainEqual(extraGuard[0]);
    // ...and so is every shared arm. A substitution leaves only the caller's, which is
    // exactly what the expiry door did to a row that carried a refund decision.
    for (const arm of sharedArms) expect(where.AND).toContainEqual(arm);
    expect(where.AND).toContainEqual(refundStateAllowsCancelWhere());
    expect(where.AND).toHaveLength(sharedArms.length + extraGuard.length);
  });

  it("asks for no refund decision on the row, in the arms the webhook door shares", async () => {
    // The same function the payment_intent.canceled webhook calls, so the two doors
    // cannot drift into asking the question in different words.
    expect(cancelSafetyArms({ ...order, refundStatus: "pending" } as any)).toContainEqual(
      refundStateAllowsCancelWhere(),
    );
    expect(sharedArms).toContainEqual(refundStateAllowsCancelWhere());
  });
});
