// The payment-success page looked for an unsettled order every five seconds,
// twelve times. Every look is a buyer read against /order/api/get-user-orders,
// which carries a per-account limiter of sixty a minute keyed on the buyer's own
// id - the same bucket every other read on that page draws from - so a slow settle
// could spend most of the buyer's own allowance on one screen, and the page that
// would then stop answering is the only thing telling them about their money.
//
// The window is what the settle needs; the count was a way of getting it. These
// cases pin the schedule, the size of the window, and what a refusal means.
import {
  LOOK_DELAYS_MS,
  MAX_LOOKS,
  nextLookDelayMs,
  viewAfterFailedLook,
} from "../../apps/user-ui/src/app/(routes)/payment-success/poll";

const windowMs = LOOK_DELAYS_MS.reduce((total, delay) => total + delay, 0);

describe("the look schedule", () => {
  it("keeps the window at about a minute and asks about half as often", () => {
    // 12 x 5s was the old window; the settle does not need more of them.
    expect(windowMs).toBeGreaterThanOrEqual(45_000);
    expect(windowMs).toBeLessThanOrEqual(75_000);
    // The immediate look plus one per delay, against thirteen before.
    expect(MAX_LOOKS).toBe(7);
  });

  it("spaces the looks out, each at least as long as the one before", () => {
    for (let i = 1; i < LOOK_DELAYS_MS.length; i += 1) {
      expect(LOOK_DELAYS_MS[i]).toBeGreaterThanOrEqual(LOOK_DELAYS_MS[i - 1]);
    }
  });

  it("answers a wait for each look in the window, and none after it", () => {
    const delays = [];
    for (let looks = 1; looks <= LOOK_DELAYS_MS.length; looks += 1) {
      const delay = nextLookDelayMs(looks);
      expect(delay).toBe(LOOK_DELAYS_MS[looks - 1]);
      delays.push(delay as number);
    }
    // Six waits after the immediate look is seven looks in total.
    expect(delays).toHaveLength(MAX_LOOKS - 1);
    // The look that spends the window has nothing after it.
    expect(nextLookDelayMs(MAX_LOOKS)).toBeNull();
    expect(nextLookDelayMs(MAX_LOOKS + 1)).toBeNull();
    expect(delays.reduce((total, delay) => total + delay, 0)).toBe(windowMs);
  });

  it("honours a longer wait than the server asked for, and never a shorter one", () => {
    // The server refused a look and said sixty seconds: asking sooner spends another refusal.
    expect(nextLookDelayMs(1, 60)).toBe(60_000);
    // A one-second answer does not make the page ask four times as often.
    expect(nextLookDelayMs(6, 1)).toBe(LOOK_DELAYS_MS[5]);
    // Nothing usable in the answer leaves the schedule alone.
    expect(nextLookDelayMs(1, null)).toBe(LOOK_DELAYS_MS[0]);
    expect(nextLookDelayMs(1, Number.NaN)).toBe(LOOK_DELAYS_MS[0]);
    expect(nextLookDelayMs(1, 0)).toBe(LOOK_DELAYS_MS[0]);
  });
});

describe("a look that did not answer", () => {
  it("never speaks about the payment, whatever the failure was", () => {
    // A refusal, a 500 and a dropped connection are the same thing to a buyer
    // waiting to hear about their money: the page did not find out.
    expect(viewAfterFailedLook("processing")).toBe("processing");
    expect(viewAfterFailedLook("checking")).toBe("processing");
  });

  it("says the check failed, not the payment, when the window ends with no read at all", () => {
    expect(viewAfterFailedLook("processing", { windowSpent: true })).toBe("unknown");
    expect(viewAfterFailedLook("checking", { windowSpent: true })).toBe("unknown");
    // The old sentence - "we could not confirm this payment" - belongs to a read
    // that succeeded and found no placed order, and nothing else.
    expect(viewAfterFailedLook("processing", { windowSpent: true })).not.toBe("unconfirmed");
  });

  it("does not walk a settled or answered screen backwards", () => {
    expect(viewAfterFailedLook("success")).toBe("success");
    expect(viewAfterFailedLook("success", { windowSpent: true })).toBe("success");
    expect(viewAfterFailedLook("unconfirmed", { windowSpent: true })).toBe("unconfirmed");
    expect(viewAfterFailedLook("unknown", { windowSpent: true })).toBe("unknown");
  });
});
