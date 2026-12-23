import {
  CASE_WINDOW_DAYS,
  RETURN_WINDOW_DEFAULT_DAYS,
  adminRequestDueAt,
  canTransition,
  caseGeneration,
  caseEligibility,
  caseHoldsTheMoney,
  caseRefundKey,
  caseUnlockAt,
  caseWindowClosesAtForOrder,
  noCaseHoldsTheMoney,
  returnWindowDaysOf,
  validateDecision,
  allocateDecisionLines,
  BUYER_REASON_SENTENCES,
  buyerReasonSentence,
  promiseDateAtMidday,
} from "../../apps/order-service/src/utils/case-rules";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const at = (iso: string) => new Date(iso);

// The number the product promises, written out rather than imported.
//
// These cases used to expect `RETURN_WINDOW_DEFAULT_DAYS` itself, so lowering the constant moved the
// expectation with it and nothing reddened: the case asserted that the code equals itself. A guard
// has to hold the promise still while the code moves, and let a person decide which of the two
// changed. 14 is the marketplace's default return window; if it changes on purpose, this reds and
// that decision gets made in the open.
const PROMISED_RETURN_WINDOW_DAYS = 14;

describe("the return window is never 'no returns'", () => {
  it.each([
    ["a product with no window on record", null, PROMISED_RETURN_WINDOW_DAYS],
    ["a product with an empty window", { returnWindowDays: null }, PROMISED_RETURN_WINDOW_DAYS],
    ["a product with zero, which is not a refusal", { returnWindowDays: 0 }, PROMISED_RETURN_WINDOW_DAYS],
    ["a product with a negative number", { returnWindowDays: -3 }, PROMISED_RETURN_WINDOW_DAYS],
    ["a product with a real window", { returnWindowDays: 7 }, 7],
    ["a made-to-order listing at the shortest window", { returnWindowDays: 7 }, 7],
  ])("%s", (_name, product, expected) => {
    expect(returnWindowDaysOf(product as any)).toBe(expected);
  });

  it("is the promise this file pins, and the constant still says the same number", () => {
    // Both halves in one place: the cases above hold the promise, and this holds the constant to it,
    // so a change to either one reds here with the difference named rather than moving silently.
    expect(RETURN_WINDOW_DEFAULT_DAYS).toBe(PROMISED_RETURN_WINDOW_DAYS);
  });
});

describe("when a case unlocks", () => {
  const help = at("2026-03-01T09:00:00Z");

  it("is 48 hours after the ask for a damage claim", () => {
    expect(caseUnlockAt({ helpCreatedAt: help, type: "damaged" }).toISOString()).toBe(
      new Date(help.getTime() + 48 * HOUR).toISOString(),
    );
  });

  it("waits for the estimated delivery date when that is later", () => {
    const due = new Date(help.getTime() + 5 * DAY);
    expect(
      caseUnlockAt({ helpCreatedAt: help, type: "not_received", estimatedDeliveryAt: due }).toISOString(),
    ).toBe(due.toISOString());
  });

  it("still waits the 48 hours when the parcel was already due", () => {
    const due = new Date(help.getTime() - 3 * DAY);
    expect(
      caseUnlockAt({ helpCreatedAt: help, type: "not_received", estimatedDeliveryAt: due }).toISOString(),
    ).toBe(new Date(help.getTime() + 48 * HOUR).toISOString());
  });

  it("does not wait for a delivery date on a damage claim", () => {
    const due = new Date(help.getTime() + 10 * DAY);
    expect(
      caseUnlockAt({ helpCreatedAt: help, type: "damaged", estimatedDeliveryAt: due }).toISOString(),
    ).toBe(new Date(help.getTime() + 48 * HOUR).toISOString());
  });
});

describe("whether a case may open", () => {
  const help = { createdAt: at("2026-03-01T09:00:00Z"), type: "damaged", caseOpenedAt: null };
  const order = { status: "Paid", refundStatus: null, fundsFrozenAt: null, estimatedDeliveryAt: null };
  const later = at("2026-03-05T09:00:00Z");

  it("opens once the seller's window has run out", () => {
    expect(caseEligibility({ order, helpRequest: help, now: later })).toEqual({ allowed: true });
  });

  it("refuses while the window is still running, and says when it unlocks", () => {
    const result = caseEligibility({ order, helpRequest: help, now: at("2026-03-02T09:00:00Z") });
    expect(result.allowed).toBe(false);
    expect(result.reason).toBe("locked");
    expect(result.unlockAt?.toISOString()).toBe(new Date(help.createdAt.getTime() + 48 * HOUR).toISOString());
  });

  it.each([
    ["no help request", { order, helpRequest: null, now: later }, "no_help_request"],
    ["a cancelled order", { order: { ...order, status: "Cancelled" }, helpRequest: help, now: later }, "order_cancelled"],
    ["an order already refunded", { order: { ...order, refundStatus: "refunded" }, helpRequest: help, now: later }, "order_refunded"],
    // The hand payout is owed, not sent, and it carries its own reason so the buyer
    // is not told the money came back (row 1460).
    ["an order whose hand payout is still owed", { order: { ...order, refundStatus: "manual_pending" }, helpRequest: help, now: later }, "order_refund_owed"],
    ["a case already open", { order, helpRequest: { ...help, caseOpenedAt: later }, now: later }, "case_already_open"],
    ["funds already frozen", { order: { ...order, fundsFrozenAt: later }, helpRequest: help, now: later }, "funds_frozen"],
  ])("refuses %s", (_name, input, reason) => {
    const result = caseEligibility(input as any);
    expect(result.allowed).toBe(false);
    expect(result.reason).toBe(reason);
  });

  it("refuses a claim past the 30-day window, counted from the estimated delivery date", () => {
    const estimatedDeliveryAt = at("2026-01-01T00:00:00Z");
    const tooLate = new Date(estimatedDeliveryAt.getTime() + (CASE_WINDOW_DAYS + 1) * DAY);
    const result = caseEligibility({
      order: { ...order, estimatedDeliveryAt },
      helpRequest: { createdAt: estimatedDeliveryAt, type: "damaged" },
      now: tooLate,
    });
    expect(result.allowed).toBe(false);
    expect(result.reason).toBe("past_window");
  });

  it("stays open on the last day of the window", () => {
    const estimatedDeliveryAt = at("2026-01-01T00:00:00Z");
    const result = caseEligibility({
      order: { ...order, estimatedDeliveryAt },
      helpRequest: { createdAt: estimatedDeliveryAt, type: "damaged" },
      now: new Date(estimatedDeliveryAt.getTime() + (CASE_WINDOW_DAYS - 1) * DAY),
    });
    expect(result.allowed).toBe(true);
  });
});

describe("a case holds the order's money against every other refund path", () => {
  it.each([
    ["a frozen order", { fundsFrozenAt: new Date(), openCaseId: null }],
    ["an order that still points at a case", { fundsFrozenAt: null, openCaseId: "case-1" }],
  ])("refuses to let %s be cancelled or refunded elsewhere", (_name, order) => {
    const reason = caseHoldsTheMoney(order as any);
    expect(reason).toMatch(/only be refunded by that case's decision/);
  });

  it("says nothing about an order with no case", () => {
    expect(caseHoldsTheMoney({ fundsFrozenAt: null, openCaseId: null })).toBeNull();
    expect(caseHoldsTheMoney(null)).toBeNull();
  });
});

describe("what a decision may say", () => {
  const total = 80_00;

  it("takes the order's own total for a full refund and ignores any amount sent", () => {
    expect(validateDecision({ outcome: "full_refund", amountMinor: 999_00, orderTotalMinor: total })).toEqual({
      ok: true,
      amountMinor: total,
      refunds: true,
    });
  });

  it("accepts a partial refund inside the total", () => {
    expect(validateDecision({ outcome: "partial_refund", amountMinor: 25_00, orderTotalMinor: total })).toEqual({
      ok: true,
      amountMinor: 25_00,
      refunds: true,
    });
  });

  it.each([
    ["zero", 0, "amount_not_positive"],
    ["negative", -100, "amount_not_positive"],
    ["fractional minor units", 12.5, "amount_not_positive"],
    ["missing", null, "amount_not_positive"],
    ["above the order total", total + 1, "amount_above_total"],
  ])("refuses a partial refund that is %s", (_name, amountMinor, reason) => {
    expect(validateDecision({ outcome: "partial_refund", amountMinor: amountMinor as any, orderTotalMinor: total })).toEqual({
      ok: false,
      reason,
    });
  });

  it("caps every decision at what is left, not at the order total", () => {
    expect(
      validateDecision({ outcome: "partial_refund", amountMinor: 200_00, orderTotalMinor: 500_00, alreadyRefundedMinor: 200_00 }),
    ).toEqual({ ok: true, amountMinor: 200_00, refunds: true });
    expect(
      validateDecision({ outcome: "partial_refund", amountMinor: 400_00, orderTotalMinor: 500_00, alreadyRefundedMinor: 200_00 }),
    ).toEqual({ ok: false, reason: "amount_above_total" });
    expect(
      validateDecision({ outcome: "full_refund", orderTotalMinor: 500_00, alreadyRefundedMinor: 200_00 }),
    ).toEqual({ ok: true, amountMinor: 300_00, refunds: true });
  });

  it("refuses to refund an order that is already fully refunded, in its own words", () => {
    // Not "amount_not_positive": the admin asked for what is left of an order,
    // and nothing is left, which is a different refusal from a bad amount.
    expect(
      validateDecision({ outcome: "full_refund", orderTotalMinor: 500_00, alreadyRefundedMinor: 500_00 }),
    ).toEqual({ ok: false, reason: "nothing_left" });
    expect(
      validateDecision({ outcome: "full_refund", orderTotalMinor: 500_00, alreadyRefundedMinor: 600_00 }),
    ).toEqual({ ok: false, reason: "nothing_left" });
  });

  it("refuses an outcome it does not know", () => {
    expect(validateDecision({ outcome: "keep_the_money", orderTotalMinor: total })).toEqual({
      ok: false,
      reason: "unknown_outcome",
    });
  });

  it.each([
    ["no_refund", 0],
    ["replacement", 0],
  ])("moves no money for %s, whatever amount came with it", (outcome, amountMinor) => {
    expect(validateDecision({ outcome, amountMinor: 50_00, orderTotalMinor: total })).toEqual({
      ok: true,
      amountMinor,
      refunds: false,
    });
  });
});

describe("the status machine does not lie", () => {
  it.each([
    ["open", "awaiting_seller", true],
    ["open", "decided", true],
    ["awaiting_seller", "decided", true],
    // Asking again resets the seller's clock rather than being refused.
    ["awaiting_seller", "awaiting_seller", true],
    ["decided", "open", true],
    ["closed", "open", true],
    ["decided", "awaiting_seller", false],
    ["closed", "decided", false],
    ["open", "closed", false],
    // The seller answering is what awaiting_seller was waiting for, and the case
    // goes back in front of a person - the status the sweep never decides.
    ["awaiting_seller", "open", true],
  ])("%s to %s is %s", (from, to, allowed) => {
    expect(canTransition(from, to)).toBe(allowed);
  });
});

describe("the keys and clocks the routes depend on", () => {
  it("keeps a decision's key across a retry, so a retry cannot refund twice", () => {
    expect(caseRefundKey("abc")).toBe("case-refund-abc");
    expect(caseRefundKey("abc", 0)).toBe(caseRefundKey("abc", 0));
    expect(caseRefundKey("abc")).not.toBe(caseRefundKey("abd"));
  });

  it("gives the decision after a reopen a key of its own", () => {
    const reopenedAt = new Date("2026-03-09T10:00:00Z");
    const generation = caseGeneration(reopenedAt);
    expect(generation).toBe(reopenedAt.getTime());
    expect(caseRefundKey("abc", generation)).not.toBe(caseRefundKey("abc", 0));
    expect(caseRefundKey("abc", generation)).toBe(caseRefundKey("abc", caseGeneration(reopenedAt)));
  });

  it("reads a case that was never reopened as generation zero", () => {
    expect(caseGeneration(null)).toBe(0);
    expect(caseGeneration(undefined)).toBe(0);
    expect(caseGeneration("2026-03-09T10:00:00Z")).toBe(new Date("2026-03-09T10:00:00Z").getTime());
  });

  it("gives the seller 48 hours from the admin's request", () => {
    const requested = at("2026-03-01T09:00:00Z");
    expect(adminRequestDueAt(requested).toISOString()).toBe(
      new Date(requested.getTime() + 48 * HOUR).toISOString(),
    );
  });
});

describe("the clause that keeps a held order out of an unattended refund", () => {
  it("accepts both an absent column and a cleared one, for both fields", () => {
    // Mongo matches a plain null against nothing when the column was never
    // written, so an order that never had a case would fall through a
    // { field: null } filter and be refunded while a case held it.
    expect(noCaseHoldsTheMoney()).toEqual({
      AND: [
        { OR: [{ fundsFrozenAt: null }, { fundsFrozenAt: { isSet: false } }] },
        { OR: [{ openCaseId: null }, { openCaseId: { isSet: false } }] },
      ],
    });
  });
});

// The flag on a help request says "a case answered this request". It says nothing
// about the order, and an order can carry more than one request: a buyer who asks
// twice gets a second request with no flag, and a route that reads only the
// request opens a second case on an order that already has one.
describe("a case is per order, not per request", () => {
  const now = at("2026-03-05T09:00:00Z");
  const order = { status: "Paid", refundStatus: null, fundsFrozenAt: null, estimatedDeliveryAt: null };
  const unlockedRequest = { createdAt: at("2026-03-01T09:00:00Z"), type: "damaged", caseOpenedAt: null };

  it("refuses a second case when the order already has one open", () => {
    expect(caseEligibility({ order, helpRequest: unlockedRequest, now }).allowed).toBe(true);

    const result = caseEligibility({ order, helpRequest: unlockedRequest, openCase: { id: "case-1" }, now });

    expect(result).toEqual({ allowed: false, reason: "case_already_open" });
  });

  it("refuses a second case once one has been decided on the order", () => {
    // Row 1185. The gate read only a case that is open now, so a decided case left the
    // order looking like one that never had a case: the request's flag says only that
    // this request was answered, the freeze is cleared on decision, and a fresh request
    // passed the gate - a second window on a question already answered.
    const result = caseEligibility({
      order,
      helpRequest: unlockedRequest,
      decidedCase: { id: "case-1", status: "decided", decidedAt: at("2026-03-04T09:00:00Z") },
      now,
    });

    expect(result).toEqual({ allowed: false, reason: "case_already_decided" });
  });

  it("refuses it whatever the second problem is, because the order has had its case", () => {
    const result = caseEligibility({
      order,
      helpRequest: { ...unlockedRequest, type: "not_as_described" },
      decidedCase: { id: "case-1", status: "closed", decidedAt: at("2026-03-04T09:00:00Z") },
      now,
    });

    expect(result.reason).toBe("case_already_decided");
  });

  it("keeps the open case's own refusal when the order has one running", () => {
    // The two are not interchangeable: one says a case is running, the other that the
    // order's case is over.
    const result = caseEligibility({ order, helpRequest: unlockedRequest, openCase: { id: "case-1" }, now });
    expect(result.reason).toBe("case_already_open");
  });

  it("answers the request that opened a decided case with the decided refusal, not the open one", () => {
    // The buyer's real path after a decision. caseOpenedAt is written once, when the
    // request opens the case, and nothing clears it, so the order's latest request still
    // carries the flag once its case is decided. Checking the flag first answered "a case
    // is open" - which is what the buyer's case page printed - for a case that is over.
    const openedThenDecided = { ...unlockedRequest, caseOpenedAt: at("2026-03-02T09:00:00Z") };

    const result = caseEligibility({
      order,
      helpRequest: openedThenDecided,
      decidedCase: { id: "case-1", status: "decided", decidedAt: at("2026-03-04T09:00:00Z") },
      now,
    });

    expect(result).toEqual({ allowed: false, reason: "case_already_decided" });
  });

  it("answers the decided refusal when money is still marked frozen on the order", () => {
    // The freeze is cleared when the decision is written, so this pair should not occur;
    // if it does, the case is over and the decided sentence is the true one, not a freeze
    // a buyer would read as a case in progress.
    const result = caseEligibility({
      order: { ...order, fundsFrozenAt: at("2026-03-02T09:00:00Z") },
      helpRequest: unlockedRequest,
      decidedCase: { id: "case-1", status: "decided", decidedAt: at("2026-03-04T09:00:00Z") },
      now,
    });

    expect(result.reason).toBe("case_already_decided");
  });

  it("still answers a running case with the open refusal while the flag is set", () => {
    // The same request, before the decision: the flag and the order agree, and the open
    // refusal is the true one.
    const result = caseEligibility({
      order,
      helpRequest: { ...unlockedRequest, caseOpenedAt: at("2026-03-02T09:00:00Z") },
      openCase: { id: "case-1" },
      now,
    });

    expect(result.reason).toBe("case_already_open");
  });

  it("tells the buyer the order's case was decided, and that a second one cannot open", () => {
    // Two facts and nothing else. The reopen control is admin-only and refuses when money
    // went out, and the buyer's app has no route to ask for one, so the sentence promises no
    // way back: "can be reopened" reads as a control the buyer can reach, or as someone
    // already looking at it.
    const sentence = buyerReasonSentence("case_already_decided");
    expect(sentence).toBeTruthy();
    expect(sentence).toContain("decided");
    expect(sentence).toContain("second case cannot be opened");
    expect(sentence!.toLowerCase()).not.toContain("reopen");
    expect(sentence as string).not.toMatch(/support/i);
  });

  it("says the same thing as the request's own flag, because it is the same refusal", () => {
    const byFlag = caseEligibility({ order, helpRequest: { ...unlockedRequest, caseOpenedAt: at("2026-03-02T09:00:00Z") }, now });
    const byOrder = caseEligibility({ order, helpRequest: unlockedRequest, openCase: { id: "case-1" }, now });

    expect(byOrder.reason).toBe(byFlag.reason);
  });
});

describe("the window closes at the end of the day the buyer is shown", () => {
  // The buyer's case page prints the last day the window is open, and it prints the answer
  // from this function rather than working out a date of its own. The stored dates are
  // midday UTC, so the arithmetic lands at 14:00 Cairo: closing the window there refused a
  // buyer who read "the last day to open one is 9 April" in the morning and came back that
  // evening. The date was honest about which day and false about how much of it.
  const paid = { status: "Paid", refundStatus: null, fundsFrozenAt: null };
  const help = { createdAt: at("2026-03-01T09:00:00Z"), type: "damaged", caseOpenedAt: null };

  it("is the end of the estimate's day, not the instant the arithmetic lands on", () => {
    // 10 March midday UTC + 30 days is 9 April at 14:00 Cairo; the window runs to the end
    // of that day, which is 21:59:59.999Z at Cairo's winter offset.
    expect(
      caseWindowClosesAtForOrder({ ...paid, estimatedDeliveryAt: at("2026-03-10T12:00:00Z") }, null)?.toISOString(),
    ).toBe("2026-04-09T21:59:59.999Z");
  });

  it("reads the offset from the timezone database, so the summer day ends an hour earlier in UTC", () => {
    // Egypt is +3 from the last Friday in April. A hardcoded +2 would put the end of 30 June
    // at 22:00 Cairo and leave an hour of the printed day closed.
    expect(
      caseWindowClosesAtForOrder({ ...paid, estimatedDeliveryAt: at("2026-05-31T12:00:00Z") }, null)?.toISOString(),
    ).toBe("2026-06-30T20:59:59.999Z");
  });

  it("moves to the arrival when a late delivery would otherwise shorten the window", () => {
    expect(
      caseWindowClosesAtForOrder(
        {
          ...paid,
          estimatedDeliveryAt: at("2026-03-01T12:00:00Z"),
          deliveredAt: at("2026-03-26T12:00:00Z"),
        },
        7,
      )?.toISOString(),
    ).toBe("2026-04-02T21:59:59.999Z");
  });

  it("is null, not a date, when there is nothing to count from", () => {
    expect(caseWindowClosesAtForOrder({ ...paid, estimatedDeliveryAt: null }, null)).toBeNull();
  });

  it("allows the case at 23:59:59.999 Cairo on that day and refuses it at 00:00:00 the next", () => {
    // The real boundary, at millisecond granularity. A spec that only checked "a day later"
    // passed while the gate refused ten hours early, which is the failure this replaces.
    const order = { ...paid, estimatedDeliveryAt: at("2026-03-10T12:00:00Z") };
    const closesAt = caseWindowClosesAtForOrder(order, null)!;
    const cairoClock = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Africa/Cairo",
      hour12: false,
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    }).format(closesAt);

    expect(cairoClock).toBe("23:59:59");
    expect(caseEligibility({ order, helpRequest: help, now: closesAt }).allowed).toBe(true);
    expect(
      caseEligibility({ order, helpRequest: help, now: new Date(closesAt.getTime() + 1) }).reason,
    ).toBe("past_window");
  });
});

describe("a not-received case needs a promise and a parcel that is not still moving", () => {
  // Row 315. Without an estimate the unlock fell back to the seller's 48 hours and
  // the 30-day window never closed, so the case could open while the parcel was in
  // transit, at any age of the order.
  const help = { createdAt: at("2026-03-01T09:00:00Z"), type: "not_received", caseOpenedAt: null };
  const base = { status: "Paid", refundStatus: null, fundsFrozenAt: null, deliveryStatus: "Delivered" };
  const late = at("2026-03-20T09:00:00Z");

  it("refuses when the order has no delivery date to check against", () => {
    const result = caseEligibility({
      order: { ...base, estimatedDeliveryAt: null },
      helpRequest: help,
      now: late,
    });
    expect(result.allowed).toBe(false);
    expect(result.reason).toBe("no_estimate");
  });

  it("does not refuse a damaged claim because the parcel was delivered", () => {
    // The other side of the not-received arm above: a parcel that arrived is not a reason to
    // refuse a claim about what arrived. What this pins is that the delivered status does not
    // refuse - not that day ten sits inside a window. The row it builds carries no deliveredAt and
    // no createdAt, so the window has nothing to measure from and answers null, and the window
    // check never runs: RETURN_WINDOW_DEFAULT_DAYS set to 1 and CASE_WINDOW_DAYS set to 5 both
    // leave this case green, measured. A case about a window needs a fixture that would refuse if
    // the window were consulted, and this is not that case.
    const result = caseEligibility({
      order: { ...base, estimatedDeliveryAt: at("2026-03-01T12:00:00Z") },
      helpRequest: { ...help, type: "damaged" },
      now: at("2026-03-11T09:00:00Z"),
    });
    expect(result.allowed).toBe(true);
  });

  it.each(["Shipped", "Out for Delivery"])("refuses while the carrier still has it (%s)", (deliveryStatus) => {
    const result = caseEligibility({
      // The estimate has passed, so the date alone would let it open.
      order: { ...base, deliveryStatus, estimatedDeliveryAt: at("2026-03-10T12:00:00Z") },
      helpRequest: help,
      now: late,
    });
    expect(result.allowed).toBe(false);
    expect(result.reason).toBe("in_transit");
    // No countdown: the estimate has passed and the parcel is the carrier's to move.
    // Returning that past date is what showed the buyer an unlocked countdown and
    // then refused them when they tapped it.
    expect(result.unlockAt).toBeNull();
  });

  it("opens once the estimate has passed and the carrier says it arrived", () => {
    expect(
      caseEligibility({
        order: { ...base, estimatedDeliveryAt: at("2026-03-10T12:00:00Z") },
        helpRequest: help,
        now: late,
      }),
    ).toEqual({ allowed: true });
  });

  it("leaves a damage claim alone: no estimate, still opens on the seller's window", () => {
    expect(
      caseEligibility({
        order: { ...base, deliveryStatus: "Shipped", estimatedDeliveryAt: null },
        helpRequest: { ...help, type: "damaged" },
        now: late,
      }),
    ).toEqual({ allowed: true });
  });

  it("is locked, not open, when the carrier says delivered but the estimate is in the future", () => {
    // The state neither rule speaks to: the date has not passed and the status says
    // it arrived. The date governs - past_window is measured from it - so the buyer
    // is shown the countdown to the promise rather than a case that opens now.
    const result = caseEligibility({
      order: { ...base, deliveryStatus: "Delivered", estimatedDeliveryAt: at("2026-04-01T12:00:00Z") },
      helpRequest: help,
      now: late,
    });
    expect(result.allowed).toBe(false);
    expect(result.reason).toBe("locked");
    expect(result.unlockAt?.toISOString()).toBe(at("2026-04-01T12:00:00Z").toISOString());
  });
});

// Every refusal the buyer can be shown has one sentence, in one place, and none
// of them sends the buyer to a support route the buyer's app does not have.
it("gives every eligibility reason a buyer sentence, and points at no support route", () => {
  const reasons = [
    "no_help_request",
    "locked",
    "past_window",
    "past_refund_limit",
    "order_cancelled",
    "order_refunded",
    "order_partially_refunded",
    "order_refund_owed",
    "order_refund_in_flight",
    "order_disputed",
    "case_already_open",
    "case_already_decided",
    "funds_frozen",
    "no_estimate",
    "in_transit",
    // A cancelled order whose card payment was captured and never refunded: its money is with
    // the platform, so it has a sentence of its own rather than "nothing to claim for".
    "order_cancelled_money_held",
  ] as const;

  for (const reason of reasons) {
    const sentence = buyerReasonSentence(reason);
    expect(sentence).toBeTruthy();
    expect(sentence as string).not.toMatch(/support/i);
  }
  expect(buyerReasonSentence(null)).toBeNull();
  expect(buyerReasonSentence("something_else")).toBeNull();
  expect(Object.keys(BUYER_REASON_SENTENCES).sort()).toEqual([...reasons].sort());
});


// Row 804: a refund belongs to the lines that came back.
//
// The seller's Revenue Earned card is per product, so an order-level amount can
// only be spread over every line of the order - which is how a product whose line
// was fully refunded kept showing revenue. These are the rules a decision follows
// to say which lines it gave back and how the money landed on them.
describe("a refund names the lines it gives back (row 804)", () => {
  const lineA = { id: "line-a", productId: "product-a", quantity: 1, price: 500 };
  const lineB = { id: "line-b", productId: "product-b", quantity: 1, price: 500 };
  const twoLines = [lineA, lineB];
  const orderTotalMinor = 1_000_00;

  const resolve = (over: Record<string, unknown> = {}) =>
    allocateDecisionLines({
      outcome: "partial_refund",
      refunds: true,
      amountMinor: 500_00,
      lineIds: ["line-a"],
      lines: twoLines,
      orderTotalMinor,
      ...over,
    } as any);

  it("takes the whole line off the product that came back and nothing off the other", () => {
    // The case the row was filed with: A 500 + B 500, line A refunded in full. A
    // must read zero and B must keep its 500, which is only possible if the refund
    // is tied to A's line.
    expect(resolve()).toEqual({
      ok: true,
      allocations: [{ lineId: "line-a", productId: "product-a", amountMinor: 500_00 }],
    });
  });

  it("names every line for a full refund, whatever the caller sent", () => {
    // A full refund is the whole order coming back. Trusting a caller's list would
    // leave a product reading revenue for a line the buyer was refunded for.
    const result = resolve({ outcome: "full_refund", amountMinor: 1_000_00, lineIds: ["line-a"] });
    expect(result).toEqual({
      ok: true,
      allocations: [
        { lineId: "line-a", productId: "product-a", amountMinor: 500_00 },
        { lineId: "line-b", productId: "product-b", amountMinor: 500_00 },
      ],
    });
  });

  it("refuses a partial refund that names no line", () => {
    // An amount with no line is the defect itself: nothing can say which product
    // gave the money back, so the only honest answer is to ask for the lines.
    expect(resolve({ lineIds: null })).toEqual({ ok: false, reason: "lines_required", capMinor: 0 });
    expect(resolve({ lineIds: [] })).toEqual({ ok: false, reason: "lines_required", capMinor: 0 });
  });

  it("refuses a line that is not on this order", () => {
    // A refund recorded against another order's line would take money off a
    // product that never returned anything.
    expect(resolve({ lineIds: ["line-a", "line-from-another-order"] })).toEqual({
      ok: false,
      reason: "unknown_line",
      capMinor: 0,
    });
  });

  it("caps a line at what the buyer paid for it, not at its price, when a coupon discounted the order", () => {
    // A 100 coupon on two 500 lines: the buyer paid 900, so 450 for each line. A
    // refund of A's line cannot give back the 500 it was priced at.
    const couponed = resolve({ amountMinor: 500_00, orderTotalMinor: 900_00 });
    expect(couponed).toEqual({ ok: false, reason: "amount_above_lines", capMinor: 450_00 });

    const allowed = resolve({ amountMinor: 450_00, orderTotalMinor: 900_00 });
    expect(allowed).toEqual({
      ok: true,
      allocations: [{ lineId: "line-a", productId: "product-a", amountMinor: 450_00 }],
    });
  });

  it("splits an amount over two lines in whole piasters that add up to the amount", () => {
    // 333.33 over two equal lines cannot be halved in piasters. Rounding each line
    // on its own would give 166.67 twice - one piaster more than was refunded -
    // and a card built from those parts would carry the difference forever.
    const result = resolve({ amountMinor: 333_33, lineIds: ["line-a", "line-b"] });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const parts = result.allocations.map((allocation) => allocation.amountMinor);
    expect(parts.reduce((sum, part) => sum + part, 0)).toBe(333_33);
    expect(Math.max(...parts) - Math.min(...parts)).toBeLessThanOrEqual(1);
    // Ties go to the lower line id, so a replayed decision cannot land differently.
    expect(parts).toEqual([166_67, 166_66]);
  });

  it("leaves nothing on a line an earlier decision already gave back", () => {
    // A reopened case or a second case on the same order must not refund the same
    // money twice. What the earlier decision took is read, not recomputed.
    const taken = new Map([["line-a", 500_00]]);
    expect(resolve({ amountMinor: 1, takenMinor: taken })).toEqual({
      ok: false,
      reason: "amount_above_lines",
      capMinor: 0,
    });
    // and the line that was not refunded still holds its own money
    expect(resolve({ amountMinor: 500_00, lineIds: ["line-b"], takenMinor: taken })).toMatchObject({
      ok: true,
      allocations: [{ lineId: "line-b", amountMinor: 500_00 }],
    });
  });

  it("refunds a coupon order in full even when each line's share rounds down", () => {
    // Three lines that add up to 100.00 on an order worth 80.00 after a coupon.
    // Each share of 80.00 rounds to 26.66, 26.66 and 26.67 - 79.99 in total - and a
    // full refund of 80.00 was then refused for being a piaster above what the
    // lines were worth. The shares are built by the splitter now, so they add up to
    // the order's own total exactly.
    const three = [
      { id: "line-a", productId: "product-a", quantity: 1, price: 33.33 },
      { id: "line-b", productId: "product-b", quantity: 1, price: 33.33 },
      { id: "line-c", productId: "product-c", quantity: 1, price: 33.34 },
    ];
    const result = allocateDecisionLines({
      outcome: "full_refund",
      refunds: true,
      amountMinor: 80_00,
      lines: three,
      orderTotalMinor: 80_00,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const parts = result.allocations.map((allocation) => allocation.amountMinor);
    expect(parts.reduce((sum, part) => sum + part, 0)).toBe(80_00);
    // and no line gives back more than it was charged
    expect(parts).toEqual([26_67, 26_66, 26_67]);
  });

  it("refunds a full order in full when the line prices round to less than the total", () => {
    // The other direction: the order's total is rounded once and the line prices
    // one by one, so the lines can add up to a piaster less than the total. A full
    // refund is the order's whole remaining amount, and the piaster has to land on
    // a line rather than be dropped.
    const lines = [
      { id: "line-a", productId: "product-a", quantity: 1, price: 33.334 },
      { id: "line-b", productId: "product-b", quantity: 1, price: 33.334 },
    ];
    const result = allocateDecisionLines({
      outcome: "full_refund",
      refunds: true,
      amountMinor: 66_67,
      lines,
      orderTotalMinor: 66_67,
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const parts = result.allocations.map((allocation) => allocation.amountMinor);
    expect(parts.reduce((sum, part) => sum + part, 0)).toBe(66_67);
  });

  it("records no lines for a decision that moves no money", () => {
    // no_refund and replacement are decisions about the order. Recording lines
    // would tell a later reader money went back for a product it never did.
    expect(resolve({ outcome: "no_refund", refunds: false, amountMinor: 0 })).toEqual({
      ok: true,
      allocations: [],
    });
  });

  it("gives back nothing on an order whose lines were free", () => {
    // Every line at zero: there is no money to allocate, and a refund of it can
    // only be zero.
    const free = [{ id: "line-a", productId: "product-a", quantity: 2, price: 0 }];
    expect(
      allocateDecisionLines({
        outcome: "full_refund",
        refunds: true,
        amountMinor: 0,
        lines: free,
        orderTotalMinor: 0,
      }),
    ).toEqual({ ok: true, allocations: [{ lineId: "line-a", productId: "product-a", amountMinor: 0 }] });
  });
});

describe("a promise is stored at midday on its own calendar day", () => {
  // Neither promiseDateAtMidday nor middayUtc appeared in a test anywhere in the repo, so
  // the comment explaining why the order page prints estimatedDeliveryAt in UTC was the
  // only thing holding that premise up.
  it("cuts a timestamp to midday on the day it names", () => {
    expect(promiseDateAtMidday("2026-12-05T23:30:00Z")?.toISOString()).toBe("2026-12-05T12:00:00.000Z");
  });

  it("stores a date-only promise at noon", () => {
    expect(promiseDateAtMidday("2026-12-05")?.toISOString()).toBe("2026-12-05T12:00:00.000Z");
  });
});
