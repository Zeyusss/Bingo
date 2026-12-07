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

const read = (file: string) => readFileSync(join(__dirname, "../..", file), "utf8");

const CARDS = [
  "apps/admin-ui/src/app/dashboard/components/MetricsOverview.tsx",
  "apps/seller-ui/src/shared/components/dashboard/MetricsOverview.tsx",
];

describe("the orders-today card says what it counts", () => {
  for (const file of CARDS) {
    it(`${file} does not claim the orders were paid today`, () => {
      const text = read(file);
      expect(text).not.toMatch(/Paid orders today/);
      expect(text).not.toMatch(/Paid today/);
      expect(text).toContain('title: "Orders placed today"');
      expect(text).toMatch(/Placed today, Cairo midnight to midnight, and paid/);
    });
  }

  it("the count it labels is still a filter on when the order was placed", () => {
    for (const file of [
      "apps/admin-service/src/utils/dashboardData.ts",
      "apps/seller-service/src/utils/dashboardData.ts",
    ]) {
      expect(read(file)).toMatch(/createdAt: businessDayWhere\(\)/);
    }
  });
});
