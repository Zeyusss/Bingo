/**
 * @jest-environment jsdom
 */
// The admin's line for a refund the provider answered and this order refused to record.
//
// The event exists on the order's log (`refund_record_refused`) and no column carries it, so this
// line is the only place an admin sees it. Two ways it can fail a reader: it can read as a refund
// this order made, which is the opposite of the fact, and it can blur the three provider outcomes
// into one sentence, which leaves the person reconciling the order without the one thing they need
// to know - whether the money was sent, accepted and not paid out, or never sent at all.
import { render, screen, cleanup } from "@testing-library/react";
import { refundNotRecordedLine } from "../../apps/admin-ui/src/utils/order-refund-state";
import RefundRecordRefusals from "../../apps/admin-ui/src/app/order/[id]/RefundRecordRefusals";

afterEach(cleanup);

const refused = (over: Partial<{ amountMinor: number | null; refundOutcome: string | null; reason: string }> = {}) => ({
  amountMinor: 25_000,
  refundOutcome: "refunded" as string | null,
  reason: "settled_elsewhere",
  ...over,
});

describe("the admin's words for a refused refund record", () => {
  it("says the order did not record the refund, and why", () => {
    const line = refundNotRecordedLine(refused());
    // The figure that was refused, and the fact that the order does not carry it.
    expect(line).toContain("250");
    expect(line).toContain("This order never recorded it");
    expect(line).toContain("already records a settled refund");
    // And it does not read as a refund this order made.
    expect(line).not.toMatch(/\brefunded\b/i);
  });

  it("keeps the three provider outcomes apart", () => {
    expect(refundNotRecordedLine(refused({ refundOutcome: "refunded" }))).toContain("The payment provider sent");
    // Accepted and not paid out is not the same fact as sent, and an admin acting on this has to
    // know which of the two they are looking at.
    const pending = refundNotRecordedLine(refused({ refundOutcome: "pending" }));
    expect(pending).toContain("accepted");
    expect(pending).toContain("has not paid it out");
    expect(refundNotRecordedLine(refused({ refundOutcome: "manual" }))).toContain(
      "Nothing at the payment provider sent",
    );
    // An outcome this build does not know says so rather than borrowing one of the three.
    const unknown = refundNotRecordedLine(refused({ refundOutcome: "disputed" }));
    expect(unknown).toContain("is not on this order");
    expect(unknown).not.toContain("The payment provider sent");
  });

  it("names no figure where the write refused one it could not price", () => {
    const line = refundNotRecordedLine(refused({ amountMinor: null }));
    expect(line).toContain("a refund");
    expect(line).not.toMatch(/[0-9]/);
  });

  it("says the reason it has, and says so when it has none", () => {
    expect(refundNotRecordedLine(refused({ reason: "row_moved" }))).toContain("the order changed while the record was being written");
    expect(refundNotRecordedLine(refused({ reason: "write_failed" }))).toContain("the write to the order failed");
    expect(refundNotRecordedLine(refused({ reason: "unknown" }))).toContain("does not say why the write was refused");
  });

  it("draws one line per refused record, and nothing when there are none", () => {
    const { rerender } = render(
      <RefundRecordRefusals
        refusals={[
          { at: "2026-12-22T08:00:00.000Z", amountMinor: 25_000, refundOutcome: "refunded", reason: "settled_elsewhere" },
          { at: "2026-12-22T09:00:00.000Z", amountMinor: null, refundOutcome: "manual", reason: "write_failed" },
        ]}
      />,
    );
    const lines = screen.getByTestId("refund-record-refusals").querySelectorAll("p");
    expect(lines).toHaveLength(2);
    expect(lines[0].textContent).toContain("it already records a settled refund");
    expect(lines[1].textContent).toContain("Nothing at the payment provider sent");

    rerender(<RefundRecordRefusals refusals={[]} />);
    expect(screen.queryByTestId("refund-record-refusals")).toBeNull();
  });
});
