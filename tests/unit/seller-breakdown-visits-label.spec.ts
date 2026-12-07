// Row 412. The seller dashboard's headline counts distinct signed-in visitors
// (one per shop and user, uniqueShopVisitors). The country, city and device
// breakdowns are bumped on every shop_visit event, so a visitor who comes ten
// times adds ten. Both are signed-in only (the only producer of the event is
// behind isAuthenticated); they differ by repeat visits. The breakdowns are a
// legitimate number, visits by place and device, but they were labelled
// "visitors" beside a headline that really is visitors. The numbers are not
// wrong, only the word was. The headline says visitors; every breakdown says visits.
import { readFileSync } from "fs";
import { join } from "path";

const read = (file: string) => readFileSync(join(__dirname, "../..", file), "utf8");
const ANALYTICS = read("apps/seller-ui/src/shared/components/dashboard/VisitorAnalytics.tsx");
const ACTIVITY = read("apps/seller-ui/src/shared/components/dashboard/OrderActivity.tsx");

describe("breakdown cards say visits, the headline says visitors", () => {
  it("the headline names distinct visitors, and its own visit count", () => {
    // Row 553 replaced "Total: N visitors" with both numbers: the count that is
    // distinct visitors and the count the shares beneath it are shares of.
    expect(ANALYTICS).toMatch(/Unique visitors: \{totalVisitors\.toLocaleString\(\)\}/);
    expect(ANALYTICS).toContain("Visits:");
    expect(ANALYTICS).not.toContain("Total:");
  });

  it("the country and city breakdowns count visits", () => {
    expect(ANALYTICS).toContain("Countries by Visits");
    expect(ANALYTICS).not.toContain("Countries by Visitors");
    for (const field of ["topCountry", "topState", "country", "location"]) {
      expect(ANALYTICS).toContain(`{${field}.visitors.toLocaleString()} visits`);
      expect(ANALYTICS).not.toContain(`{${field}.visitors.toLocaleString()} visitors`);
    }
  });

  it("the world-activity card and the device card count visits", () => {
    expect(ACTIVITY).not.toMatch(/"visitor", "visitors"/);
    expect(ACTIVITY).not.toMatch(/Visitors: \{/);
    expect(ACTIVITY).toContain("Visits by Device");
    expect(ACTIVITY).not.toContain("Device Usage Breakdown");
  });
});
