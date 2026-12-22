// A moment on the seller's order page, read the same way in every device zone.
//
// The row this pins is the clock half of `caseMoment`. The day half was fixed first and pinned by
// `date-formatting-uses-the-shop-zone.spec.ts`, which asserts the day - and that case passed while
// the clock beside it was the device's, because a day assertion cannot see a clock.
//
// The instrument is the literal, and the reason it is not a frozen clock: both device zones agree
// on the shop's clock at any one instant, so a case frozen at one instant and asserted in one zone
// passes for the wrong reason. What makes this case discriminating is that the shop's hour and the
// device's hour disagree for the instant it names, and the premise below asserts that rather than
// assuming it. Under the suite's own UTC pin, `2026-12-21T22:30:00Z` is 22:30 on this box's clock
// and 00:30 in Cairo, so the old `date.getHours()` line printed "22 December 2026 at 22:30" here -
// that number is the UTC hour, not a device rendering. The device rendering was measured on the
// running stack by the live verifier: "22 December 2026 at 00:30" in Cairo and "at 14:30" in Los
// Angeles for this instant, and for the boundary instant below "at 01:30" and "at 15:30".
//
// The end-to-end two-zone drive (Cairo and Los Angeles against the running stack) is the live
// verifier's, on this head; `jest.unit.config.js` pins every worker to UTC, so a `TZ=` on the
// command line cannot reach a spec and a second zone inside jest would be a fiction.
import { caseMoment } from "../../apps/seller-ui/src/app/(routes)/order/[id]/page";

const INSTANT = "2026-12-21T22:30:00Z";

it("has an instant whose device clock and shop clock disagree", () => {
  // The premise, asserted: if the suite ever stops pinning UTC this still holds, because the two
  // hours below differ in every zone except Cairo's own - where this case would then be a tautology
  // and should be replaced rather than kept green.
  expect(new Date(INSTANT).getHours()).not.toBe(0);
});

it("prints the shop's clock on the seller's case line, not the device's", () => {
  expect(caseMoment(INSTANT)).toBe("22 December 2026 at 00:30");
});

it("agrees with the day case on the boundary instant, clock included", () => {
  expect(caseMoment("2026-12-01T23:30:00.000Z")).toBe("2 December 2026 at 01:30");
});

it("says nothing for a value it cannot read, rather than printing a time for it", () => {
  expect(caseMoment(null)).toBeNull();
  expect(caseMoment("not a date")).toBeNull();
});
