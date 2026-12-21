// The owed-refund reading must read the status column the way the page's other reader does.
//
// `refundOwedReading` is what the buyer's card and the seller's card price a refund from. Its first
// arm answers `{ kind: "verifying" }` for `unverified` - the provider could not be read, and
// `settle-pending-refund.ts:738-747` says nothing may be settled by hand until it can - and the arm
// after it answers `{ kind: "priced" }` from the recorded cap.
//
// The status was read raw, `String(order.refundStatus ?? "")`, while the sentence on the same page
// reads the same column through `stateOf`, which trims. A value stored with a trailing space was
// therefore no state at all to this function: it missed the verifying arm, fell to the cap, and the
// card offered a hand settlement on a row whose provider had never been read. Both readers now read
// one column one way.
//
// The controls matter as much as the fix: a row that *is* unverified must still answer verifying, and
// a priced row must still price, or a change that trimmed away the states themselves would pass a
// case written only from the padded side.
import { refundOwedReading } from "@packages/utils/order-status";

// A cap recorded before the provider stopped answering, so the cap arm is the one a missed state
// falls into, and it is reachable rather than zero.
const cappedRow = (refundStatus: string) => ({
  total: 500,
  refundStatus,
  refundOwedMinor: 10000,
  refundedMinor: 0,
  refundSettledMinor: 0,
});

describe("refundOwedReading reads the status column through the shared accessor", () => {
  it("answers verifying for an unverified status stored with a trailing space", () => {
    expect(refundOwedReading(cappedRow("unverified "))).toEqual({ kind: "verifying" });
  });

  it("answers verifying for the untrimmed value as well, so the fix did not move the state", () => {
    expect(refundOwedReading(cappedRow("unverified"))).toEqual({ kind: "verifying" });
  });

  it("still prices a capped row whose status is a padded state that is not verifying", () => {
    // "pending" is not an arm of its own: it falls to the cap, and trimming must not change that.
    expect(refundOwedReading(cappedRow("pending "))).toEqual({ kind: "priced", owedMinor: 10000 });
  });

  it("still answers none for a padded status that means the money is already back", () => {
    expect(refundOwedReading(cappedRow("refunded "))).toEqual({ kind: "none" });
  });
});
