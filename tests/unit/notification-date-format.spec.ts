// The two notification lists print a moment, in the reader's own clock, at the product's format.
//
// A private `formatDate` in each of them pinned "en-US" and left the zone to the machine, so the
// same stored instant printed as a different time - and past midnight, a different day - for two
// people looking at the same row. It also printed "9:41 PM" in apps whose every other screen uses
// 24 hours. The tree had already answered the question these sites were asking: `formatMoment`
// reads the day and the time off the same clock in the reader's zone, and its comment says why a
// moment differs from a day-only fact.
//
// Source assertions rather than renders, because the defect is which formatter the file calls:
// a page render would pass while the private helper sat there unused, and the next edit would put
// it back. This is the one shape a formatting rule can be held in without a screenshot per page.
import { readFileSync } from "fs";
import { join } from "path";

const root = join(__dirname, "../..");

const SITES = [
  "apps/seller-ui/src/app/(routes)/dashboard/notifications/page.tsx",
  "apps/user-ui/src/app/(routes)/profile/page.tsx",
  // The admin notification list carried the same private helper, character for character, so an
  // admin read the same instant in the machine's zone at the same 12-hour form. It was outside
  // this list until now, which meant the guard stayed green over the one page that still had the
  // defect - the place a reader looks to learn the rule is covered.
  "apps/admin-ui/src/app/dashboard/notifications/page.tsx",
];

describe("the notification lists' timestamps", () => {
  it.each(SITES)("%s reads a moment through the shared formatter", (site) => {
    const source = readFileSync(join(root, site), "utf8");
    expect(source).toMatch(/import \{ formatMoment \} from "@packages\/utils\/date"/);
    expect(source).toMatch(/formatMoment\(/);
  });

  it.each(SITES)("%s pins no locale of its own and leaves no zone to the machine", (site) => {
    const source = readFileSync(join(root, site), "utf8");
    // The two calls the defect was made of. A date printed here goes through formatMoment, which
    // fixes the zone question and the 24-hour question in one place.
    expect(source).not.toMatch(/toLocaleDateString/);
    expect(source).not.toMatch(/toLocaleTimeString/);
  });
});
