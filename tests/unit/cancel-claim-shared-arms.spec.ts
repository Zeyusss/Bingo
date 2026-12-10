// The cancellation claim's shared arms are an invariant, not a default.
//
// `cancelOrderClaim` cancels an order on behalf of four doors: the buyer's route, the
// admin's route, the dispute decision and the expiry decision. Three questions are the
// same for all of them - the row has not moved to another delivery step, no refund
// decision is recorded on it, and the chargeback-loss shape is the one the caller read -
// and they used to be a fallback: the option was called `guard` and its value REPLACED
// them. The expiry door passed one, so it cancelled with no `unset("refundStatus")` at
// all, and a row carrying a refund decision went to Cancelled.
//
// These cases are on the helper rather than on a door, because the trap was the helper's
// shape: any caller written tomorrow reads `extraGuard` as "one more condition", and the
// case below is what fails if that ever stops being true.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

import { cancelOrderClaim, cancelSafetyArms } from "../../apps/order-service/src/utils/order-cancel";
import { unset } from "../../packages/libs/mongo/unset";

const order = {
  id: "order-1",
  status: "pending_payment",
  deliveryStatus: "Ordered",
  refundedMinor: 0,
  total: 300,
  paymentMethod: "Card",
};

const claimWith = async (options: Record<string, any>) => {
  const calls: any[] = [];
  const tx = {
    orders: {
      updateMany: async (args: any) => {
        calls.push(args);
        return { count: 1 };
      },
    },
  };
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
    expect(where.AND).toContainEqual(unset("refundStatus"));
  });

  it("adds a caller's own condition to the shared arms instead of swapping them out", async () => {
    const extraGuard = [{ needsReconciliationAt: { not: null } }];
    const { where } = await claimWith({ extraGuard });

    // The caller's arm is there...
    expect(where.AND).toContainEqual(extraGuard[0]);
    // ...and so is every shared arm. A substitution leaves only the caller's, which is
    // exactly what the expiry door did to a row that carried a refund decision.
    for (const arm of sharedArms) expect(where.AND).toContainEqual(arm);
    expect(where.AND).toContainEqual(unset("refundStatus"));
    expect(where.AND).toHaveLength(sharedArms.length + extraGuard.length);
  });

  it("refuses a loss's own refund state with the same arm as any other decision", async () => {
    // Row 1636's third fact, and the reason its population is narrow: the loss writes
    // "disputed" only onto a row with no refund state, and every cancel door asks this arm,
    // which refuses a row carrying ANY refund decision. So no door can turn such a row into a
    // Cancelled one while the loss stands, and "a cancelled order with the loss on it and a
    // refund abandoned" cannot exist. If this arm is ever narrowed to named values, the
    // population widens and the reinstatement re-open stops covering it.
    const decidedStates = ["pending", "manual", "manual_pending", "refunded", "disputed"];
    const { where: disputedWhere } = await claimWith({});
    for (const state of decidedStates) {
      const arms = cancelSafetyArms({ ...order, refundStatus: state } as any);
      expect(arms).toContainEqual(unset("refundStatus"));
      expect(arms).toEqual(sharedArms);
    }
    // And the arm is what refuses it: only an absent or null state passes, so a set value -
    // "disputed" included - matches no row the claim may write.
    expect(unset("refundStatus")).toEqual({
      OR: [{ refundStatus: null }, { refundStatus: { isSet: false } }],
    });
    expect(disputedWhere.AND).toContainEqual(unset("refundStatus"));
  });

  it("asks for no refund decision on the row, in the arms the webhook door shares", async () => {
    // The same function the payment_intent.canceled webhook calls, so the two doors
    // cannot drift into asking the question in different words.
    expect(cancelSafetyArms({ ...order, refundStatus: "pending" } as any)).toContainEqual(
      unset("refundStatus"),
    );
    expect(sharedArms).toContainEqual(unset("refundStatus"));
  });
});
