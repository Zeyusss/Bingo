// The refusal a person sees after pressing "Record it" on an unverified refund, and the confirm
// text they read before it, are two sentences about one failure on one screen. On the rendered
// screen at head 39ab0e22e they were the same sentence twice: the refusal opened with the confirm
// text's own clause ("Nobody has been able to read this refund at the payment provider") and sent
// the person to "the refund queue with 'Confirm, then record it'" - the control they had just
// pressed, on the screen that owns it. The frames are 2209-refused-1280 and 2209-dialog-1280.
//
// What each sentence is for decides which one gives way. The confirm text is read before the
// press, so it carries the fact and the reason; the refusal is read after it, so it carries what
// happened and what is left. The refusal keeps the control's name, because a caller reaching the
// route directly cannot guess it from a field called acknowledgeUnverified, and it loses the
// pointer at a queue the caller is already looking at.
import { UNVERIFIED_REFUND_PROVIDER_UNREADABLE } from "@packages/utils/hand-payout-reference";
import { settleConfirmText } from "../../apps/admin-ui/src/utils/refund-queue";

const ask = settleConfirmText("unverified", "confirm_provider_first");

it("names the control that records this, without sending the person to the queue they are on", () => {
  expect(UNVERIFIED_REFUND_PROVIDER_UNREADABLE).toContain("Confirm, then record it");
  // The pointer is the defect: the control is on the screen that prints this sentence.
  expect(UNVERIFIED_REFUND_PROVIDER_UNREADABLE).not.toContain("from the refund queue");
});

it("does not repeat the confirm text's own opening clause", () => {
  // The confirm text keeps the fact, because it is what the person reads before pressing.
  expect(ask).toContain("Nobody has been able to read this refund at the payment provider");
  // The refusal must not open with the same clause again, one box below it.
  expect(UNVERIFIED_REFUND_PROVIDER_UNREADABLE).not.toContain(
    "Nobody has been able to read this refund",
  );
});

it("says what happened and that the row stayed in the queue", () => {
  expect(UNVERIFIED_REFUND_PROVIDER_UNREADABLE).toContain("nothing was recorded");
  expect(UNVERIFIED_REFUND_PROVIDER_UNREADABLE).toContain("still in the queue");
});
