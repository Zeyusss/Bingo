// The queue's refusal line, decided by the server (row 2233).
//
// The admin reconciliation queue used to compose this sentence from the row's columns, in four
// arms, while the clear route decided the same question from the same row through
// `refundRecordOutcome`. The two drifted: on the legacy shape - the whole total in
// `refundOwedMinor` beside a settled marker - the screen printed 300.00 and the route's own
// refusal said 100.00, one row and one fact with two figures.
//
// So the assertions here are on the sentence, not on a code the page would have to map: the page
// prints what this returns, and a case that only pinned the code would pass while the words
// drifted.
import { recordRefusalForQueue } from "../../apps/order-service/src/utils/reconciliation-money";

const row = (over: Record<string, any> = {}) => ({
  refundStatus: null,
  refundedMinor: 0,
  refundOwedMinor: null,
  refundSettledMinor: null,
  refundSettledBaseMinor: null,
  chargebackLostAt: null,
  chargebackLostMinor: null,
  total: 300,
  ...over,
});

describe("the refusal the queue prints is the clear route's own", () => {
  it("prices the debt, not the column, on the legacy shape that made the two disagree", () => {
    // 300.00 in the column beside 200.00 settled: the screen printed 300.00, the route refuses on
    // the 100.00 that is actually still owed. This is the whole of row 2233 in one assertion.
    const refusal = recordRefusalForQueue(
      row({ refundedMinor: 30000, refundOwedMinor: 30000, refundSettledMinor: 20000 }),
    );
    expect(refusal?.code).toBe("owed_to_buyer");
    expect(refusal?.sentence).toContain("still owes 100.00");
    expect(refusal?.sentence).not.toContain("still owes 300.00");
  });

  it("names the disputed payment, and the loss when the bank has already ruled", () => {
    const live = recordRefusalForQueue(row({ refundStatus: "disputed" }));
    expect(live?.code).toBe("in_flight");
    expect(live?.sentence).toContain("under a bank dispute");

    const lost = recordRefusalForQueue(
      row({ refundStatus: "disputed", chargebackLostAt: new Date("2026-12-01T00:00:00Z") }),
    );
    expect(lost?.sentence).toContain("lost to a chargeback");
    // The present tense over a decided dispute is the defect this arm already fixed once.
    expect(lost?.sentence).not.toContain("is under a bank dispute");
  });

  it("says the provider could not be read on the unverified state", () => {
    const refusal = recordRefusalForQueue(row({ refundStatus: "unverified" }));
    expect(refusal?.code).toBe("in_flight");
    expect(refusal?.sentence).toContain("payment provider could not be read");
  });

  it("refuses a refunded status with no amount, and says nothing is still moving", () => {
    const refusal = recordRefusalForQueue(row({ refundStatus: "refunded" }));
    expect(refusal?.code).toBe("refunded_without_amount");
    expect(refusal?.sentence).toContain("no amount is recorded");
    expect(refusal?.sentence).toContain("Nothing is still moving");
  });

  it("refuses an amount with no total to compare it against", () => {
    const refusal = recordRefusalForQueue(row({ refundedMinor: 10000, total: 0 }));
    expect(refusal?.code).toBe("unknown_amount");
    expect(refusal?.sentence).toContain("records no total");
  });

  it("names the part that came back when it is less than the order", () => {
    const refusal = recordRefusalForQueue(row({ refundedMinor: 10000 }));
    expect(refusal?.code).toBe("partial");
    expect(refusal?.sentence).toContain("100.00 EGP of the 300.00 EGP");
  });

  it("refuses a status it does not know rather than reading it as no refund", () => {
    const refusal = recordRefusalForQueue(row({ refundStatus: "hand_edited" }));
    expect(refusal?.code).toBe("unrecognised_refund_status");
    expect(refusal?.sentence).toContain('"hand_edited"');
  });

  it("refuses on the debt alone, with nothing recorded as refunded", () => {
    // The shape the cancel door writes: a cap with no recorded amount (orders.ts:8003-8006 says a
    // row is queued with refundOwedMinor and no amount). The record arm used to read the debt only
    // inside `recorded > 0`, so this row produced no refusal, the provider decided, and a provider
    // answering "nothing came back" let the clear COMPLETE an order that records money owed to the
    // buyer. Refusing is the safe direction: a refused close keeps the row visible.
    const refusal = recordRefusalForQueue(row({ refundOwedMinor: 30000 }));
    expect(refusal?.code).toBe("owed_to_buyer");
    expect(refusal?.sentence).toContain("still owes 300.00");
  });

  it("explains the row that settled money and records no refund, without calling it a refusal", () => {
    // Money moved and nothing is recorded as a refund: the clear asks the provider here and may
    // close the order, so the queue carries an explanation rather than a refusal. Every row the
    // queue lists has a server sentence saying why it is there (row 2233).
    const refusal = recordRefusalForQueue(row({ refundSettledMinor: 10000, total: 0 }));
    expect(refusal?.code).toBe("settled_without_record");
    expect(refusal?.sentence).toContain("100.00");
    expect(refusal?.sentence).toContain("asks the payment provider");
  });

  it("says nothing for a row whose record raises no refusal", () => {
    // Paid, nothing refunded: the provider decides at the clear, so the queue prints no refusal.
    expect(recordRefusalForQueue(row())).toBeNull();
    // A record at the total reads as refunded in full, which the clear closes rather than refuses.
    expect(recordRefusalForQueue(row({ refundedMinor: 30000 }))).toBeNull();
  });

  it("leaves the three provider-dependent reasons to the clear, where the provider is asked", () => {
    // partial_at_provider, unaskable and unattributable are decided from a provider reading, which
    // this function deliberately does not take: a hundred rows would be a hundred round trips on
    // every page load. A record that says nothing gets null here and the clear answers it.
    const silent = recordRefusalForQueue(row({ refundedMinor: 0, refundStatus: null }));
    expect(silent).toBeNull();
  });
});
