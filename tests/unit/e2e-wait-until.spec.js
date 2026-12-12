// The poll the e2e suite waits with, tested without a stack.
//
// The case this exists for ("an admin resend sends the confirmation of a given-up
// order") read the order document once, straight after the mail appeared in the
// catcher, and asserted `notifiedAt` - a field the sweep writes after it sends and
// after it writes two notification rows. That read failed whenever it landed inside
// that window, which made the case report on its own timing rather than on the code.
//
// A poll cannot be proved by reverting it in a suite whose subject is a two-minute
// cron: the reverted line passes whenever the machine happens to be slow, so the
// proof would be a coin landing on its edge. It is proved here instead, against a
// read that answers on a schedule this file controls.
const fs = require("fs");
const path = require("path");
const {
  waitUntil,
  SWEEP_INTERVAL_MS,
  NOTIFY_MARKER_DEADLINE_MS,
  MAIL_DEADLINE_MS,
} = require("../../tests/e2e/wait-until.js");

// A clock this file advances by hand, so a deadline test does not sleep for real.
const fakeClock = (start = 0) => {
  let now = start;
  return {
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
  };
};

describe("waiting for something the system writes asynchronously", () => {
  it("costs one read and no waiting when the value is already there", async () => {
    const clock = fakeClock();
    const realNow = Date.now;
    Date.now = clock.now;
    try {
      const reads = [];
      const value = await waitUntil({
        read: async () => {
          reads.push(1);
          return { notifiedAt: new Date(0) };
        },
        ok: (row) => row?.notifiedAt != null,
        deadlineMs: 45_000,
        sleep: clock.sleep,
      });
      expect(value.notifiedAt).not.toBeNull();
      expect(reads).toHaveLength(1);
    } finally {
      Date.now = realNow;
    }
  });

  it("keeps reading until the marker lands, which is the whole of the fix", async () => {
    // The exact shape that failed: the first two reads see a row the sweep has
    // mailed and not yet stamped, the third sees the stamp. A single read answers
    // null here; the poll answers the row.
    const clock = fakeClock();
    const realNow = Date.now;
    Date.now = clock.now;
    try {
      const answers = [null, null, { notifiedAt: new Date(0) }];
      let reads = 0;
      const value = await waitUntil({
        read: async () => answers[Math.min(reads++, answers.length - 1)],
        ok: (row) => row?.notifiedAt != null,
        deadlineMs: 45_000,
        sleep: clock.sleep,
      });
      expect(reads).toBe(3);
      expect(value.notifiedAt).not.toBeNull();
      expect(clock.now()).toBe(10_000);
    } finally {
      Date.now = realNow;
    }
  });

  it("returns the last value it saw when the deadline passes, so the failure names it", async () => {
    // Not a throw: the caller's own assertion is the one that fails, and it fails
    // saying what the row actually read rather than that a helper gave up.
    const clock = fakeClock();
    const realNow = Date.now;
    Date.now = clock.now;
    try {
      let reads = 0;
      const value = await waitUntil({
        read: async () => {
          reads += 1;
          return { notifiedAt: null, notifyAttempts: reads };
        },
        ok: (row) => row?.notifiedAt != null,
        deadlineMs: 20_000,
        sleep: clock.sleep,
      });
      expect(value.notifiedAt).toBeNull();
      expect(value.notifyAttempts).toBe(reads);
      expect(clock.now()).toBeGreaterThanOrEqual(20_000);
    } finally {
      Date.now = realNow;
    }
  });
});

describe("the two deadlines against the sweep they wait on", () => {
  const job = fs.readFileSync(
    path.join(__dirname, "../../apps/order-service/src/jobs/order-notifications.job.ts"),
    "utf8",
  );

  it("reads the sweep's interval from the job itself, not from a copy of it", () => {
    const cron = /scheduleJob\(\s*'order-notifications'\s*,\s*'\*\/(\d+) \* \* \* \*'/.exec(job);
    expect(cron).not.toBeNull();
    const intervalMs = Number(cron[1]) * 60_000;
    expect(intervalMs).toBe(SWEEP_INTERVAL_MS);
  });

  it("waits less than one sweep interval for the marker", () => {
    // Longer than the interval and the order's SECOND mail - the one that follows a
    // failed stamp - would satisfy the case, hiding the failure it exists to catch.
    expect(NOTIFY_MARKER_DEADLINE_MS).toBeLessThan(SWEEP_INTERVAL_MS);
  });

  it("waits one sweep interval plus two minutes of batch for the mail", () => {
    // The resend waits for the next tick, and the tick runs the whole batch before it
    // reaches this order, so a deadline inside one interval fails on the box's mood.
    // The margin is pinned, not just the direction: 180s - the number this replaced -
    // was one interval plus sixty seconds, which is what made the case a coin.
    expect(MAIL_DEADLINE_MS).toBeGreaterThanOrEqual(SWEEP_INTERVAL_MS + 120_000);
  });
});
