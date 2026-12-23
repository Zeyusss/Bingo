// Row 3847: a partially refunded order told the buyer "This order was already refunded."
//
// A refund that came back for part of the order sets the same `refundStatus` column as a
// whole-order refund - the money moved, so the column is set - so the general arm at the end of
// `caseEligibility` caught it and printed a claim about the whole order over a row where part of
// the money never came back. The refusal itself is right: one refund decision per order is the
// rule, and the buyer cannot open a second case for the rest. Only the words were false.
//
// The two figures that tell the two rows apart are already on the order: `refundedMinor` is what
// was refunded, `total` is what the order cost. `isPartiallyRefunded` reads them once and both
// doors ask it, so the case-open gate and the message door cannot drift apart again.
// The message door's module graph reaches Prisma, which is not configured in a unit run: mocked
// the way the other specs that import `order-support` mock it, with no connection made.
jest.mock("@packages/libs/prisma", () => {
  const prisma: any = {
    orders: { findUnique: jest.fn() },
    help_requests: { findFirst: jest.fn() },
    order_cases: { aggregateRaw: jest.fn(async () => []), findFirst: jest.fn() },
    order_items: { findMany: jest.fn(async () => []) },
    products: { findMany: jest.fn(async () => []) },
    $transaction: jest.fn(),
  };
  return { __esModule: true, default: prisma };
});
import {
  BUYER_REASON_SENTENCES,
  buyerReasonSentence,
  caseEligibility,
  isPartiallyRefunded,
} from "../../apps/order-service/src/utils/case-rules";
import { helpRequestRefusal } from "../../apps/order-service/src/utils/order-support";

const at = (iso: string) => new Date(iso);

const help = { createdAt: at("2026-03-01T09:00:00Z"), type: "damaged", caseOpenedAt: null };
const later = at("2026-03-05T09:00:00Z");
const order = { status: "Paid", refundStatus: null as string | null, fundsFrozenAt: null, estimatedDeliveryAt: null };

const eligible = (extra: Record<string, unknown>) =>
  caseEligibility({ order: { ...order, ...extra } as any, helpRequest: help, now: later });

const PARTIAL_SENTENCE = BUYER_REASON_SENTENCES.order_partially_refunded;

it("refuses a part refund with a reason of its own, not the whole-order one", () => {
  expect(eligible({ refundStatus: "refunded", refundedMinor: 5000, total: 120 })).toEqual({
    allowed: false,
    reason: "order_partially_refunded",
  });
});

it("keeps the whole-order reason and sentence when the refund is the whole order", () => {
  expect(eligible({ refundStatus: "refunded", refundedMinor: 12000, total: 120 })).toEqual({
    allowed: false,
    reason: "order_refunded",
  });
  expect(BUYER_REASON_SENTENCES.order_refunded).toBe("This order was already refunded.");
});

it("does not claim a part refund on a row whose total it cannot measure", () => {
  // `Math.round(Number(total ?? 0) * 100)` reads an absent total as zero, and zero cannot be less
  // than a positive refund, so the row keeps the sentence that is true of what it can see rather
  // than claiming a partial it cannot size.
  expect(eligible({ refundStatus: "refunded", refundedMinor: 5000 })).toEqual({
    allowed: false,
    reason: "order_refunded",
  });
  expect(isPartiallyRefunded({ refundedMinor: 5000 })).toBe(false);
});

it("does not claim a part refund with no money recorded, or with more refunded than the order cost", () => {
  expect(isPartiallyRefunded({ refundedMinor: 0, total: 120 })).toBe(false);
  expect(isPartiallyRefunded({ refundedMinor: null, total: 120 })).toBe(false);
  expect(isPartiallyRefunded({ refundedMinor: 13000, total: 120 })).toBe(false);
  expect(isPartiallyRefunded(null)).toBe(false);
});

it("says part of the order, and never the whole order, in the sentence the buyer reads", () => {
  expect(PARTIAL_SENTENCE).toBe(BUYER_REASON_SENTENCES.order_partially_refunded);
  expect(buyerReasonSentence("order_partially_refunded")).toBe(PARTIAL_SENTENCE);
  expect(PARTIAL_SENTENCE).toContain("Part of this order was already refunded");
  expect(PARTIAL_SENTENCE).not.toBe(BUYER_REASON_SENTENCES.order_refunded);
});

it("names a route the buyer's app has, and no control it does not", () => {
  // The doctrine in case-open-refusals.ts: a sentence may name the contact page, which every
  // screen reaches, and never "Message the seller", which only renders on the order page while
  // `canMessageSeller` holds. A refusal that sends the buyer to a control that is not there is
  // the defect those sentences were recut for.
  expect(PARTIAL_SENTENCE).toContain("contact page");
  expect(PARTIAL_SENTENCE).not.toMatch(/message the seller/i);
});

it("gives the message door the same sentence as the case door", () => {
  const partial = { status: "Paid", refundStatus: "refunded", refundedMinor: 5000, total: 120 };
  expect(helpRequestRefusal(partial as any)).toBe(PARTIAL_SENTENCE);
  const whole = { status: "Paid", refundStatus: "refunded", refundedMinor: 12000, total: 120 };
  expect(helpRequestRefusal(whole as any)).toBe(BUYER_REASON_SENTENCES.order_refunded);
});
