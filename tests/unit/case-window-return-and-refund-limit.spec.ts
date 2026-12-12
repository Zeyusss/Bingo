// Row 221. The case deadline is not one number. It is the later of two clocks - the
// estimated delivery date plus 30 days, and the day the parcel actually arrived plus the
// product's own return window - and it is capped by the 180-day limit in which a refund
// can still be paid.
//
// The defect this replaces: the gate read the estimate alone, so a parcel that arrived 25
// days late left a 7-day product five days to complain in and one that arrived after the
// 30 days had closed left none - a delay that was the carrier's shrank the buyer's right.
// The delivered clock takes over once the lateness passes 30 days minus the window (23 days
// for a 7-day product), so the widening case is a 30-day-late delivery, pinned below. The
// cap is the counterweight, and it is in the gate rather than in the refund path because a
// case that can only be refused at the end must not be opened on the day.
import { caseEligibility, caseWindowClosesAt } from "../../apps/order-service/src/utils/case-rules";

const at = (iso: string) => new Date(iso);

// The request the gate reads: a not-received case, asked long enough ago that the 48-hour
// seller wait is over, on an order the carrier has delivered.
const helpRequest = { createdAt: at("2026-01-01T00:00:00Z"), type: "not_received", caseOpenedAt: null };

const eligibilityAt = (
  now: string,
  order: Record<string, unknown>,
  returnWindowDays: number | null
) =>
  caseEligibility({
    order: { status: "Delivered", refundStatus: null, deliveryStatus: "Delivered", ...order },
    helpRequest,
    openCase: null,
    decidedCase: null,
    returnWindowDays,
    now: at(now),
  });

it("a late delivery widens the window past estimate + 30 when the product's return window reaches further", () => {
  // Estimated 10 January, delivered 30 days late on 9 February, 7-day product: the
  // delivered clock closes on 16 February, past the estimate's 9 February. The old rule
  // refused this buyer on 10 February, ten days after the parcel turned up.
  const order = { estimatedDeliveryAt: at("2026-01-10T00:00:00Z"), deliveredAt: at("2026-02-09T00:00:00Z"), createdAt: at("2026-01-01T00:00:00Z") };
  // The end of 16 February in Cairo, not the instant the arithmetic landed on: the window
  // closes at the end of the day the buyer is shown.
  expect(caseWindowClosesAt({ ...order, returnWindowDays: 7, placedAt: order.createdAt })?.toISOString()).toBe("2026-02-16T21:59:59.999Z");
  expect(eligibilityAt("2026-02-12T00:00:00Z", order, 7).allowed).toBe(true);
  // And it still closes, on the delivered clock rather than never.
  expect(eligibilityAt("2026-02-17T00:00:00Z", order, 7)).toMatchObject({ allowed: false, reason: "past_window" });
});

it("a 30-day product delivered on time closes at delivery + 30, not later", () => {
  const order = { estimatedDeliveryAt: at("2026-01-10T00:00:00Z"), deliveredAt: at("2026-01-10T00:00:00Z"), createdAt: at("2026-01-01T00:00:00Z") };
  expect(caseWindowClosesAt({ ...order, returnWindowDays: 30, placedAt: order.createdAt })?.toISOString()).toBe("2026-02-09T21:59:59.999Z");
  expect(eligibilityAt("2026-02-08T12:00:00Z", order, 30).allowed).toBe(true);
  expect(eligibilityAt("2026-02-10T00:00:00Z", order, 30)).toMatchObject({ allowed: false, reason: "past_window" });
});

it("the 180-day limit refuses a case the window would still allow", () => {
  // A very late delivery pushes the delivered clock past the refund limit. Opening a case
  // there would hand the buyer a case number for money the platform can no longer move.
  const order = { estimatedDeliveryAt: at("2026-01-10T00:00:00Z"), deliveredAt: at("2026-07-25T00:00:00Z"), createdAt: at("2026-01-01T00:00:00Z") };
  const closes = caseWindowClosesAt({ ...order, returnWindowDays: 30, placedAt: order.createdAt });
  expect(closes?.toISOString()).toBe("2026-06-30T00:00:00.000Z"); // placedAt + 180, the cap
  expect(eligibilityAt("2026-07-01T00:00:00Z", order, 30)).toMatchObject({
    allowed: false,
    reason: "past_refund_limit",
  });
});

it("without a delivery date the window is estimate + 30, as it was", () => {
  const order = { estimatedDeliveryAt: at("2026-01-10T00:00:00Z"), deliveredAt: null, createdAt: at("2026-01-01T00:00:00Z") };
  expect(caseWindowClosesAt({ ...order, returnWindowDays: 30, placedAt: order.createdAt })?.toISOString()).toBe("2026-02-09T21:59:59.999Z");
  expect(eligibilityAt("2026-02-10T00:00:00Z", order, 30)).toMatchObject({ allowed: false, reason: "past_window" });
});

it("the buyer's sentence for the cap says why, not just that it is closed", () => {
  const { BUYER_REASON_SENTENCES } = require("../../apps/order-service/src/utils/case-rules");
  expect(BUYER_REASON_SENTENCES.past_refund_limit).toMatch(/180 days/);
  expect(BUYER_REASON_SENTENCES.past_refund_limit).toMatch(/refund can be paid/);
});

it("with no date to count from, the window never closes and the hard limit is the only clock", () => {
  // The state a seller who only updates the status leaves behind: placement writes no
  // estimate, and nothing has been delivered. The window answers null on purpose -
  // "leaves the window open rather than silently expired" - and the gate is bounded by the
  // 180-day limit instead, which it refuses on its own before it ever asks about the window.
  //
  // Pinned because nothing pinned it: the behaviour is a documented choice, and the case
  // that keeps it a choice rather than an accident is this one. A `damaged` and a
  // `not_as_described` request are the types that reach the window check here - a
  // `not_received` one is refused earlier with `no_estimate`, since the delivery date is
  // the question that type asks.
  const order = { estimatedDeliveryAt: null, deliveredAt: null, createdAt: at("2026-01-01T00:00:00Z") };
  expect(caseWindowClosesAt({ ...order, returnWindowDays: 14, placedAt: order.createdAt })).toBeNull();

  for (const type of ["damaged", "not_as_described", "other"]) {
    const ask = { createdAt: at("2026-01-03T00:00:00Z"), type, caseOpenedAt: null };
    const atDay = (now: string) =>
      caseEligibility({
        order: { status: "Delivered", refundStatus: null, deliveryStatus: "Ordered", ...order },
        helpRequest: ask,
        openCase: null,
        decidedCase: null,
        returnWindowDays: 14,
        now: at(now),
      });
    // Open at any age inside the limit, which is what "the window stays open" means.
    expect(atDay("2026-06-01T00:00:00Z")).toMatchObject({ allowed: true });
    // And refused on the limit itself, with the reason that has its own sentence.
    expect(atDay("2026-07-01T00:00:00Z")).toMatchObject({ allowed: false, reason: "past_refund_limit" });
  }

  expect(caseEligibility({ order: { ...order, status: "Paid" }, helpRequest,
    returnWindowDays: 14, now: at("2026-01-10T00:00:00Z") })).toMatchObject({ allowed: false, reason: "no_estimate" });

  // The date the buyer is told when there is no window to tell them: the same instant the
  // gate refuses on, from one definition.
  const { refundLimitAtForOrder } = require("../../apps/order-service/src/utils/case-rules");
  expect(refundLimitAtForOrder(order)?.toISOString()).toBe("2026-06-30T00:00:00.000Z");
  expect(refundLimitAtForOrder(null)).toBeNull();
});
