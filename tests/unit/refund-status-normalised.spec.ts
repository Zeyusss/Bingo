// The two questions the page asks of a refund status, called directly.
//
// Neither can be reached through the page for every state it decides. `isHandPayoutStatus` is
// consulted only after the sentence disjunct, and `manual_settled` and `failed` carry sentences
// in `HAND_PAYOUT_SENTENCES`, so on the page the disjunct answers first and the guard is never
// the deciding test for those two members. `refundStateUnconfirmed` was an inline list in the
// component until this cut, which meant the only instrument that could reach it was a render on
// whichever column the fixture happened to read.
//
// So both are pinned here, over their whole families, padded and unpadded. A guard a render
// cannot observe is a guard whose case is not a render.
import {
  refundInFlight,
  refundStateUnconfirmed,
} from "../../packages/utils/refund-in-flight";
import { HAND_PAYOUT_ARMS, isHandPayoutStatus } from "../../packages/utils/refund-copy";

describe("the hand family, padded and not", () => {
  // The whole family, not only the in-flight members: these are the two the page can never use
  // the guard as the deciding test for, so they are the two this case exists for.
  const family = ["manual", "manual_pending", "manual_settled", "failed"];

  it("reads a padded family member as that member", () => {
    for (const state of family) {
      expect(isHandPayoutStatus(state)).toBe(true);
      expect(isHandPayoutStatus(` ${state} `)).toBe(true);
      expect(isHandPayoutStatus(`\t${state}\n`)).toBe(true);
    }
  });

  it("still says no to a state outside the family, padded or not", () => {
    for (const state of ["pending", "unverified", "refunded", "", "manualish"]) {
      expect(isHandPayoutStatus(state)).toBe(false);
      expect(isHandPayoutStatus(` ${state} `)).toBe(false);
    }
    expect(isHandPayoutStatus(null)).toBe(false);
    expect(isHandPayoutStatus(undefined)).toBe(false);
  });

  it("is the family the arms declare, so a fifth state joins the case without an edit", () => {
    expect([...HAND_PAYOUT_ARMS.states].sort()).toEqual([...family].sort());
  });
});

describe("the unconfirmed states, padded and not", () => {
  it("reads a padded unconfirmed state as unconfirmed, on either column", () => {
    for (const state of ["pending", "unverified"]) {
      expect(refundStateUnconfirmed({ refundStatus: state })).toBe(true);
      expect(refundStateUnconfirmed({ refundStatus: ` ${state} ` })).toBe(true);
      expect(refundStateUnconfirmed({ caseRefundStatus: state })).toBe(true);
      expect(refundStateUnconfirmed({ caseRefundStatus: ` ${state} ` })).toBe(true);
    }
  });

  it("says no to a state that is not a caution, padded or not", () => {
    for (const state of ["manual", "manual_pending", "manual_settled", "failed", "refunded", ""]) {
      expect(refundStateUnconfirmed({ refundStatus: state })).toBe(false);
      expect(refundStateUnconfirmed({ refundStatus: ` ${state} ` })).toBe(false);
    }
    expect(refundStateUnconfirmed({})).toBe(false);
  });

  it("agrees with the in-flight gate about a padded unconfirmed state being in flight", () => {
    // The pair is what the page reads together, and the padded forms must agree with the
    // unpadded ones on both: in flight, and a caution.
    for (const state of ["pending", "unverified"]) {
      expect(refundInFlight({ refundStatus: ` ${state} ` })).toBe(true);
      expect(refundStateUnconfirmed({ refundStatus: ` ${state} ` })).toBe(true);
    }
  });
});
