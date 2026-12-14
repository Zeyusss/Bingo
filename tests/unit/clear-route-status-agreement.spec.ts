// The admin clear of an unattributed refund writes two descriptors into one row: the status comes
// from refundStatusPromotion and the cleared fields from refundRecord. Two answers to one question
// in one write, and only one of them a function of the other's input.
//
// They agree today. This is a shape assertion rather than a fixture assertion: both descriptors are
// driven from the same input, so a change to either one reds here instead of landing a row whose
// status says refunded while its cleared fields still describe a refund that is waiting - or the
// reverse, which is a row that reads as settled to every screen while the queue still owns it.
// The module reaches prisma at import time, so the client is stubbed: these two descriptors are pure
// functions and nothing here touches the database.
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));

import { refundRecord, refundStatusPromotion } from "../../apps/order-service/src/utils/order-refund-record";

const STATUS_OF = (pending: boolean) =>
  refundStatusPromotion({ orderId: "order-1", refundedTotalMinor: 500_00, pending }).data.refundStatus;

describe("the clear route's status and its cleared fields answer the same question", () => {
  it("names the same status the clearing descriptor implies, in both directions", () => {
    // Settled: the promotion says refunded, and the record for a refunded row clears the fields.
    expect(STATUS_OF(false)).toBe(refundRecord(true).refundStatus);
    // Not settled: the promotion says pending, and the record for a pending row keeps them,
    // because a pending row is still in the queue where refundOwedMinor is what a person pays.
    expect(STATUS_OF(true)).toBe(refundRecord(false).refundStatus);
  });

  it("clears the three fields exactly when the status it writes says the refund is settled", () => {
    for (const pending of [false, true]) {
      const status = STATUS_OF(pending);
      // The record for the state the status names, not the one this route happens to pass: the
      // question is whether the two descriptors agree about the same row.
      const record = refundRecord(status === "refunded");
      const cleared = record.refundOwedMinor === null && record.refundSettledBaseMinor === null && record.refundNote === null;
      expect(cleared).toBe(status === "refunded");
    }
  });
});
