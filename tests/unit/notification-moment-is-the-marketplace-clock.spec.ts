// The seller notifications page tells a reader which clock its times are on, and that clock is the
// marketplace's.
//
// Row 4147. The comment above the page's formatter promised "the reader's own clock", and three doc
// comments in `packages/utils/date.ts` said the same - while every formatter there reads its parts
// through `partsInMarketplaceZone`, a fixed zone. A seller in another zone reading the comment would
// expect their own time and get Cairo's, with nothing on the screen to explain the difference. The
// code is right and the sentences were wrong, so this file pins what the page's formatter actually
// prints for a reader whose device is on a different zone: the words and the behaviour cannot drift
// apart again without a case going red.
//
// The reader's zone is named, not assigned. This file used to set `process.env.TZ` at module scope
// and then read the device's rendering with `toLocaleDateString`; Node fixes its zone when the Date
// engine is first used, and a jest worker has already used it by the time a spec file loads, so the
// assignment did not move Date's local getters and both cases below read the runner's zone instead.
// The repository's other date cases stand in for a reader's zone the same way this file does now
// (`tests/unit/date-cairo-day.spec.ts`), and `date-format-moment.spec.ts` says why it carries no
// `process.env.TZ` at all. A zone passed to the formatter is a reading of that zone whatever the
// runner's own zone is.
//
// The device is on a zone far from Cairo, and the premise is asserted rather than assumed. The
// instant is 21:41 on 9 December in Cairo and 09:41 on 10 December on the device, so the day and the
// clock disagree in exactly the way the page's comment used to promise they would not.
import { formatMoment, formatTime, formatWeekday } from "@packages/utils/date";

const INSTANT = "2026-12-09T19:41:00.000Z";
const DEVICE_ZONE = "Pacific/Kiritimati";

const onTheDevice = (iso: string) => ({
  day: new Intl.DateTimeFormat("en-GB", { timeZone: DEVICE_ZONE, day: "numeric", month: "short" }).format(
    new Date(iso),
  ),
  clock: new Intl.DateTimeFormat("en-GB", {
    timeZone: DEVICE_ZONE,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(iso)),
  weekday: new Intl.DateTimeFormat("en-GB", { timeZone: DEVICE_ZONE, weekday: "long" }).format(new Date(iso)),
});

describe("the premise", () => {
  it("has the device on a zone where the instant falls on another day, at another clock", () => {
    const device = onTheDevice(INSTANT);
    expect(device.day).toBe("10 Dec");
    expect(device.clock).toBe("09:41");
    expect(device.weekday).toBe("Thursday");
  });
});

describe("the page prints the marketplace's moment, not the reader's", () => {
  it("prints the Cairo day and clock for a reader on another zone", () => {
    // The whole string, and the device's own rendering beside it, so the case cannot pass by the two
    // zones happening to agree on this instant.
    expect(formatMoment(INSTANT)).toBe("9 Dec 2026, 21:41");
    expect(formatMoment(INSTANT)).not.toBe(`10 Dec 2026, ${onTheDevice(INSTANT).clock}`);
  });

  it("prints the marketplace's clock with no day attached", () => {
    expect(formatTime(INSTANT)).toBe("21:41");
    expect(formatTime(INSTANT)).not.toBe(onTheDevice(INSTANT).clock);
  });

  it("prints the marketplace's weekday, which is the day it printed rather than the device's", () => {
    // The weekday and the day have to name the same date: on this instant the device is already on
    // Thursday while the day printed beside the weekday is the 9th, a Wednesday.
    expect(formatWeekday(INSTANT)).toBe("Wednesday");
    expect(formatWeekday(INSTANT)).not.toBe(onTheDevice(INSTANT).weekday);
  });
});
