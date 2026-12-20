// The refusal a person sees after pressing "Record it" on an unverified refund, and the confirm
// text they read before it, are two sentences about one failure on one screen. On the rendered
// screen at head 39ab0e22e they were the same sentence twice: the refusal opened with the confirm
// text's own clause ("Nobody has been able to read this refund at the payment provider") and sent
// the person to "the refund queue with 'Confirm, then record it'" - the control they had just
// pressed, on the screen that owns it. The frames are 2209-refused-1280 and 2209-dialog-1280.
//
// What each sentence is for decides which one gives way. The confirm text is read before the
// press, so it carries the fact and the reason; the refusal is read after it, so it carries what
// happened and what is left. The refusal keeps a control's name, because a caller reaching the
// route directly cannot guess it from a field called acknowledgeUnverified, and it loses the
// pointer at a queue the caller is already looking at.
//
// The first pass fixed the queue pointer and left the name, and the name was the defect one layer
// in: it named the recording control on a row whose whole problem is that nobody had read the
// provider, so it told a person to record a payout before anyone had asked, and the control that can
// actually move the row - the provider-only read the queue prints as "Check provider refund" - went
// unnamed. It also described a read that had not happened: the refusal is before the provider is
// asked. So the sentence names the check, and says the read has not been made rather than that it
// failed.
//
// The recording control does not meet this sentence at all: the queue's recording arm adds
// acknowledgeUnverified on every unverified row (apps/admin-ui/src/app/dashboard/refunds/page.tsx),
// so it passes the gate, and what meets the refusal is a caller posting neither field. That is why
// the comment says it this way rather than the simpler story - a reader who believes the recording
// control prints this sentence concludes the queue's acknowledgement is redundant, removes it, and
// then the record path does meet the sentence, which sends them to the check, and after "none" they
// still cannot record without the acknowledgement they just removed.
import { UNVERIFIED_REFUND_PROVIDER_UNREADABLE } from "@packages/utils/hand-payout-reference";
import { settleConfirmText } from "../../apps/admin-ui/src/utils/refund-queue";

const ask = settleConfirmText("unverified", "confirm_provider_first", null);

it("names the control that reads the provider, not the one the person has just pressed", () => {
  // "Check provider refund" is the queue's own label for the provider-only read, and the only
  // control on the row that can change an unverified answer.
  expect(UNVERIFIED_REFUND_PROVIDER_UNREADABLE).toContain("Check provider refund");
  // It must not name the recording control: on an unverified row that tells a person to record a
  // payout before anyone has read the provider.
  expect(UNVERIFIED_REFUND_PROVIDER_UNREADABLE).not.toContain("Confirm, then record it");
  // And the pointer fixed by the first pass stays fixed.
  expect(UNVERIFIED_REFUND_PROVIDER_UNREADABLE).not.toContain("from the refund queue");
});

it("does not claim the provider was read, because the refusal is before the read", () => {
  // The gate that answers this sits above the provider probe, so "still cannot be read" asserted a
  // read that had not been attempted. What is true is that it has not been read yet.
  expect(UNVERIFIED_REFUND_PROVIDER_UNREADABLE).toContain("has not been read");
  expect(UNVERIFIED_REFUND_PROVIDER_UNREADABLE).not.toMatch(/still cannot be read/);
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
