// The provider-refused stamp is an attempt record, and it outlives the refund.
//
// Measured, not imagined: a `settle-pending-refund` pass over a stamped row writes
// `{ refundStatus: "refunded", refundedMinor: 50000, refundOwedMinor: null, refundSettledMinor: { increment: 50000 } }`
// and no `refundProviderRefusedAt` key at all, so a refused row that was paid back by hand ends
// `refunded` and still stamped. The stamp is history; a reader that names the column gets history.
//
// `providerRefusedRefund` is the one place that pairs it with the status a refusal leaves behind,
// and these cases pin both halves of that: it reads as refused while the refund is still `manual`,
// and it does not once the money has been dealt with. The source pins at the end are what keep a
// later reader from taking the raw column again - that is the defect this file exists to prevent,
// not the sentence it was first noticed in.
import fs from "fs";
import path from "path";
import { providerRefusedRefund } from "@packages/utils/refund-refusal";

const REFUSED_AT = new Date("2026-12-01T10:00:00Z");

// The row a refusal leaves: the stamp and `manual` written in one statement.
const refused = { refundStatus: "manual", refundedMinor: 50000, refundOwedMinor: 50000, refundProviderRefusedAt: REFUSED_AT };

// The row the settle leaves, from the write captured off `settlePendingRefund`: the money has gone
// back and the stamp is untouched.
const settledAfterRefusal = {
  refundStatus: "refunded",
  refundedMinor: 50000,
  refundOwedMinor: null,
  refundSettledMinor: 50000,
  refundProviderRefusedAt: REFUSED_AT,
};

it("reads as refused while the refund is still the one the provider refused", () => {
  expect(providerRefusedRefund(refused)).toBe(true);
});

it("does not read as refused once the money has gone back", () => {
  // The whole point: this row was refused and then paid, and the stamp is still on it.
  expect(settledAfterRefusal.refundProviderRefusedAt).toEqual(REFUSED_AT);
  expect(providerRefusedRefund(settledAfterRefusal)).toBe(false);
});

it("does not read as refused on a row a hand payout is already queued for", () => {
  // The gate is the status a refusal leaves behind. `manual_pending` has its own sentence saying
  // the money is still owed, so the refusal line there would be a second answer to a question the
  // page has already answered - and widening the gate is a behaviour change, not a tidy-up.
  expect(providerRefusedRefund({ ...refused, refundStatus: "manual_pending" })).toBe(false);
});

it("reads as refused on no row that carries no stamp", () => {
  expect(providerRefusedRefund({ refundStatus: "manual" })).toBe(false);
  expect(providerRefusedRefund({ refundStatus: "manual", refundProviderRefusedAt: null })).toBe(false);
  expect(providerRefusedRefund(null)).toBe(false);
  expect(providerRefusedRefund(undefined)).toBe(false);
});

it("is the only way the two readers ask the question", () => {
  const headline = fs.readFileSync(
    path.join(__dirname, "../../packages/utils/order-headline-for-order.ts"),
    "utf8",
  );
  // The ungated reader that made the row real: it computed `refundFailed` from the raw column, and
  // only two arms' ordering kept that from a screen. It asks the helper now.
  expect(headline).toContain("providerRefusedRefund(order)");
  expect(headline).not.toMatch(/refundProviderRefusedAt\s*!=/);
  expect(headline).not.toMatch(/refundProviderRefusedAt\s*===?\s*null/);

  const operatorCopy = fs.readFileSync(
    path.join(__dirname, "../../packages/utils/operator-refund-copy.ts"),
    "utf8",
  );
  // The admin list's line, which was already gated on the same two facts: it asks the helper too,
  // so the two readers cannot drift apart the day one of them changes its mind.
  expect(operatorCopy).toContain("providerRefusedRefund(order)");
  expect(operatorCopy).not.toContain("order?.refundProviderRefusedAt &&");
});
