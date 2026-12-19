// The predicate that decides whether a cancellation writes a refund record at all.
//
// It is cased here rather than through the route because the door refuses any order that already
// carries a refund status (orders.ts:7852, refundStateRefusesCancel), so the arm can only ever see
// a row with no status today. That makes the status half of this predicate unreachable from the
// route and still load-bearing: a later relaxation of that refusal list would hand the arm a
// `manual_pending` row, and the predicate is what would decide what happens to it.
const { nothingLeftToSend } = require("../../packages/utils/cancel-refusal");

describe("nothingLeftToSend", () => {
  it("writes no record when there is no status and nothing to send", () => {
    expect(nothingLeftToSend({ refundStatus: null }, { owedMinor: 0 })).toBe(true);
    expect(nothingLeftToSend({ refundStatus: null }, { owedMinor: null })).toBe(true);
  });

  it("keeps the record when a status says a person still has it, even with nothing to send", () => {
    // A case reservation raises the committed figure with nothing moving and carries
    // manual_pending: a zero cap there is a debt a person still has to pay. Writing no record
    // would put refundStatus null on the row, drop it out of the queue, and leave that debt
    // invisible - so the door must write the record.
    expect(nothingLeftToSend({ refundStatus: "manual_pending" }, { owedMinor: 0 })).toBe(false);
    expect(nothingLeftToSend({ refundStatus: "pending" }, { owedMinor: 0 })).toBe(false);
  });

  it("keeps the record when the cap is money a person can send", () => {
    expect(nothingLeftToSend({ refundStatus: null }, { owedMinor: 5000 })).toBe(false);
    expect(nothingLeftToSend({ refundStatus: "manual_pending" }, { owedMinor: 5000 })).toBe(false);
  });
});
