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

// The four names the defect can wear. A page satisfies the positive above by importing and calling
// `formatMoment` once, and can still print the visible timestamp with a third call that pins nothing:
// `toLocaleString()` with no arguments is the machine's locale and zone, and `new Intl.DateTimeFormat()`
// asks the same question in another spelling. A negative that names only the two calls the private
// helper happened to use lets both through, so the guard stays green over exactly the class of page it
// exists to catch. The list is here, once, so the next name is one edit rather than three.
const FORBIDDEN = [/toLocaleDateString/, /toLocaleTimeString/, /toLocaleString/, /Intl\.DateTimeFormat/];

const printedBy = (source: string) => FORBIDDEN.filter((pattern) => pattern.test(source)).map(String);

// A page of the shape the guard is for, with the timestamp printed by whatever the caller passes.
const pagePrintingWith = (timestamp: string) =>
  [
    'import { formatMoment } from "@packages/utils/date";',
    "",
    "export const NotificationRow = ({ row }: { row: Row }) => (",
    "  <tr>",
    "    <td>{formatMoment(row.day)}</td>",
    `    <td>{${timestamp}}</td>`,
    "  </tr>",
    ");",
  ].join("\n");

describe("the notification lists' timestamps", () => {
  it.each(SITES)("%s reads a moment through the shared formatter", (site) => {
    const source = readFileSync(join(root, site), "utf8");
    expect(source).toMatch(/import \{ formatMoment \} from "@packages\/utils\/date"/);
    expect(source).toMatch(/formatMoment\(/);
  });

  it.each(SITES)("%s pins no locale of its own and leaves no zone to the machine", (site) => {
    const source = readFileSync(join(root, site), "utf8");
    // Every call the defect can be made of. A date printed here goes through formatMoment, which
    // fixes the zone question and the 24-hour question in one place.
    expect(printedBy(source)).toEqual([]);
  });
});

describe("a page that satisfies the positive and prints the timestamp itself", () => {
  it("catches a page that calls formatMoment for one field and prints the timestamp with toLocaleString", () => {
    const source = pagePrintingWith("row.at.toLocaleString()");
    // The positive is satisfied by the call above, so only the negative can catch this page.
    expect(source).toMatch(/formatMoment\(/);
    expect(printedBy(source)).toEqual(["/toLocaleString/"]);
  });

  it("catches a page that prints the timestamp with Intl.DateTimeFormat", () => {
    const source = pagePrintingWith("new Intl.DateTimeFormat().format(row.at)");
    expect(source).toMatch(/formatMoment\(/);
    expect(printedBy(source)).toEqual(["/Intl\\.DateTimeFormat/"]);
  });
});
