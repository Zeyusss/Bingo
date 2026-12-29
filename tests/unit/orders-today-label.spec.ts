// Row 418, label half (and row 472). Both dashboards count orders by `createdAt`
// inside the Cairo business day, over the sale-order statuses: orders PLACED today
// that are paid NOW. The cards said "Paid orders today" / "Paid today", which a
// reader takes to mean money taken today - an order placed at 23:50 and paid at
// 00:10 counts for yesterday, and an order placed yesterday and paid this morning
// counts nowhere they would look. The order carries no paid timestamp, so the
// count cannot be made to mean "paid today"; the label now says what it counts.
//
// The day is Cairo's: no shop carries a timezone of its own, so every shop reads
// the platform's business day (packages/utils/day-window.ts).
import { readFileSync } from "fs";
import { join } from "path";
import { METRIC_TITLES } from "../../apps/seller-ui/src/shared/components/dashboard/metricTitles";

const read = (file: string) => readFileSync(join(__dirname, "../..", file), "utf8");

// Where each card's title comes from. The admin card writes the string at the entry; the seller
// card takes it from `metricTitles`, so that the money case can import the words instead of
// retyping them - a copy edit then moves the card and the case together.
const CARDS: { file: string; titleSource: string }[] = [
  { file: "apps/admin-ui/src/app/dashboard/components/MetricsOverview.tsx", titleSource: 'title: "Orders placed today"' },
  {
    file: "apps/seller-ui/src/shared/components/dashboard/MetricsOverview.tsx",
    titleSource: "title: METRIC_TITLES.ordersToday",
  },
];

describe("the orders-today card says what it counts", () => {
  for (const { file, titleSource } of CARDS) {
    it(`${file} does not claim the orders were paid today`, () => {
      const text = read(file);
      expect(text).not.toMatch(/Paid orders today/);
      expect(text).not.toMatch(/Paid today/);
      expect(text).toContain(titleSource);
      expect(text).toMatch(/Placed today, Cairo midnight to midnight, and paid/);
    });
  }

  it("the imported label is the one the card has to say", () => {
    // The seller card's title is read from here rather than scanned as text, so the two are one
    // string: the sentence above pins the card to the import, and this pins the import to the words.
    expect(METRIC_TITLES.ordersToday).toBe("Orders placed today");
  });

  it("the count it labels is still a filter on when the order was placed", () => {
    for (const file of [
      "apps/admin-service/src/utils/dashboardData.ts",
      "apps/seller-service/src/utils/dashboardData.ts",
    ]) {
      expect(read(file)).toMatch(/createdAt: businessDayWhere\(\)/);
    }
  });
});
