// A case that was decided and left the order's money where it was has to block a cancel.
//
// The guard that used to stand in the way was the open-case mark, and the decision itself is
// what clears that mark - so on a decided order it was always silent. These are the two
// decisions that keep the money (the claim failed, or a replacement is owed) and the two that
// do not, plus the sentence the buyer reads, which has to name the decision rather than where
// the parcel is.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: { get: jest.fn(), set: jest.fn() } }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));

import {
  DECISION_OUTCOMES_THAT_BLOCK_CANCEL,
  cancelRefusedByDecisionSentence,
  decisionBlocksCancel,
} from "../../apps/order-service/src/utils/case-rules";
import { cancelSafetyArms } from "../../apps/order-service/src/utils/order-cancel";

it("blocks on the two outcomes that keep the money, and only those", () => {
  expect([...DECISION_OUTCOMES_THAT_BLOCK_CANCEL]).toEqual(["no_refund", "replacement"]);
  for (const outcome of ["no_refund", "replacement"]) {
    expect(decisionBlocksCancel(outcome)).toBe(true);
  }
  // The refunding outcomes are refused by the refund status the decision writes, which has
  // its own sentence; a second one here would describe the same refusal twice.
  for (const outcome of ["full_refund", "partial_refund"]) {
    expect(decisionBlocksCancel(outcome)).toBe(false);
  }
  expect(decisionBlocksCancel(null)).toBe(false);
  expect(decisionBlocksCancel("something_new")).toBe(false);
});

it("names the decision in the sentence the buyer reads", () => {
  expect(cancelRefusedByDecisionSentence("no_refund")).toBe(
    "The case on this order was decided against a refund, so the order cannot be cancelled. You can read the decision on your case.",
  );
  expect(cancelRefusedByDecisionSentence("replacement")).toBe(
    "The case on this order was decided in favour of a replacement, so the order cannot be cancelled. You can read the decision on your case.",
  );
  // An outcome this code does not know still refuses, and claims only what is certain.
  expect(cancelRefusedByDecisionSentence("something_new")).toBe(
    "The case on this order has been decided, so the order cannot be cancelled. You can read the decision on your case.",
  );
  for (const outcome of ["no_refund", "replacement", null]) {
    expect(cancelRefusedByDecisionSentence(outcome)).not.toMatch(/packed|delivered|parcel/i);
  }
});

it("carries the arm where every unattended close asks its questions", () => {
  // The claim is where the cancel is actually decided; a guard that only reads the route
  // leaves the webhook, the expiry decision and the admin door open.
  expect(JSON.stringify(cancelSafetyArms({ deliveryStatus: "Ordered" }))).toContain(
    "caseDecisionBlocksCancelAt",
  );
});
