// A day printed from an instant moves for a reader whose device is not on Cairo time: 23:30Z is
// already the next day there, so a seller or buyer reading at the boundary saw the other date.
//
// Each case calls the function the site actually uses - `caseMoment`, `shopDay`, `lastViewedDay` -
// rather than re-typing the options here. An earlier version of this file re-typed the call and
// stayed green with `timeZone` deleted from all three sites: a case that asserts the platform's
// behaviour proves nothing about the code under test.
//
// The premise is asserted rather than assumed: the device is pinned to UTC and the case checks that
// the naive and the zoned rendering of the same instant disagree. If they agree, the assignment did
// not take effect and the case reds for that reason instead of passing by accident.
const REAL_TZ = process.env.TZ;
process.env.TZ = "UTC";

import { caseMoment } from "../../apps/seller-ui/src/app/(routes)/order/[id]/page";
import { shopDay } from "../../apps/seller-ui/src/app/page";
import { lastViewedDay } from "../../apps/user-ui/src/hooks/useComparisonRecovery";
import { MARKETPLACE_TIME_ZONE } from "../../packages/utils/day-window";

const INSTANT = "2026-12-01T23:30:00.000Z";
const NOW = new Date("2026-12-20T12:00:00.000Z");

afterAll(() => {
  process.env.TZ = REAL_TZ;
});

const naiveDay = (iso: string) =>
  new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" });
const zonedDay = (iso: string) =>
  new Date(iso).toLocaleDateString("en-GB", {
    timeZone: MARKETPLACE_TIME_ZONE,
    day: "numeric",
    month: "long",
    year: "numeric",
  });

describe("the premise", () => {
  it("has the device on a zone where the boundary instant falls on another day", () => {
    expect(process.env.TZ).toBe("UTC");
    expect(naiveDay(INSTANT)).not.toBe(zonedDay(INSTANT));
    expect(naiveDay(INSTANT)).toContain("1");
    expect(zonedDay(INSTANT)).toContain("2");
  });
});

describe("every site prints the shop's day", () => {
  it("caseMoment", () => {
    // The whole string, not the day alone: this case passed while the clock beside the day was
    // read from the device, because a day assertion cannot see a clock. The clock half has its own
    // file, `case-moment-clock-is-the-shops.spec.ts`, which runs under two device zones.
    expect(caseMoment(INSTANT)).toBe("2 December 2026 at 01:30");
  });

  it("shopDay keeps each line's own shape - Joined has no day, Updated has no year", () => {
    // The two lines printed different things before this cut and still do: a zone fix must not
    // change a character a seller reads.
    const joined = shopDay(INSTANT, "joined");
    const updated = shopDay(INSTANT, "updated");
    expect(joined).toContain("Dec");
    expect(joined).toContain("2026");
    expect(joined).not.toMatch(/\b2\b/);
    expect(updated).toContain("Dec 2");
    expect(updated).not.toContain("2026");
  });

  it("lastViewedDay", () => {
    expect(lastViewedDay(INSTANT, NOW)).toContain("Dec 2");
  });
});
