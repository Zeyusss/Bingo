// Polling with a deadline, in one place, so a case that waits for something the
// system writes asynchronously can be tested without a stack.
//
// The suite had two shapes of wait and only one of them was a wait at all: the
// mail catcher was polled every 5s against a deadline, and the order document was
// read ONCE immediately after the mail was observed. That single read asserted a
// fact the sweep writes after it sends - the job marks `notifiedAt` only after the
// mail has gone and after the seller and admin notifications are written
// (order-notifications.job.ts, `sendEmail` then `stampNotified`) - so the case
// failed whenever the poll happened to observe the mail inside that window. A case
// that cannot reliably observe its subject reports on itself, not on the code.
//
// The two deadlines are not free numbers and the unit spec pins both relationships
// against the sweep's own cron expression rather than against a copy of it:
//
//   marker deadline < sweep interval < mail deadline
//
// The marker deadline has to stay UNDER one sweep interval, because an order whose
// stamp failed is mailed again on the next tick and stamped then - a deadline
// longer than the interval would let the second mail satisfy the assertion and
// hide the very failure the case exists to catch. The mail deadline has to be
// longer than one interval plus a batch, because the resend waits for the next
// tick and a batch on a loaded box runs for a while after it starts.
const SWEEP_INTERVAL_MS = 120_000;
const NOTIFY_MARKER_DEADLINE_MS = 45_000;
const MAIL_DEADLINE_MS = 300_000;

// Reads until `ok` accepts the value or the deadline passes, then returns the last
// value read - never throws, so the caller's own assertion is the one that fails
// and it fails naming the value it actually saw. The first read happens before any
// sleep: a value that is already there costs one read and no waiting.
const waitUntil = async ({ read, ok, deadlineMs, intervalMs = 5_000, sleep }) => {
  const pause = sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const deadline = Date.now() + deadlineMs;
  let value = await read();
  while (!ok(value) && Date.now() < deadline) {
    await pause(intervalMs);
    value = await read();
  }
  return value;
};

module.exports = {
  waitUntil,
  SWEEP_INTERVAL_MS,
  NOTIFY_MARKER_DEADLINE_MS,
  MAIL_DEADLINE_MS,
};
