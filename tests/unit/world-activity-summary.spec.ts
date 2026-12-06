// Row 266. The seller's "Customer Orders Distribution" card prints "Global order
// activity ... N orders from M visitors". Those numbers were a sum over the rows
// the server had already filtered to the countries its coordinate table knows, so
// a country missing from that table was in neither the total nor the list.
//
// The server now sends every country with a visitor or an order, and this helper
// is what the card sums: all of them for the totals, and the unplaceable ones
// kept aside so the card can name them. The map still plots only the rows it has
// coordinates for.
import {
  summariseWorldActivity,
  type WorldActivityRow,
} from "../../apps/seller-ui/src/shared/components/dashboard/world-activity-totals";

const row = (
  country: string,
  orders: number,
  visitors: number,
  placeable = true,
): WorldActivityRow => ({ country, orders, visitors, placeable });

describe("the card's global totals", () => {
  it("counts a country the map cannot place in the total", () => {
    const summary = summariseWorldActivity([
      row("Egypt", 1, 10),
      row("Atlantis", 2, 4, false),
    ]);

    expect(summary.totalOrders).toBe(3);
    expect(summary.totalVisitors).toBe(14);
  });

  it("names every country the map cannot place, so the total does not read as complete", () => {
    const summary = summariseWorldActivity([
      row("Egypt", 1, 10),
      row("Atlantis", 2, 4, false),
      row("Narnia", 5, 0, false),
    ]);

    expect(summary.unplacedRows.map((r) => r.country)).toEqual(["Atlantis", "Narnia"]);
    expect(summary.unplacedOrders).toBe(7);
    expect(summary.unplacedVisitors).toBe(4);
    expect(summary.placeableRows.map((r) => r.country)).toEqual(["Egypt"]);
  });

  it("leaves a card whose countries all plot with nothing to name", () => {
    // The control: the ordinary shop is unchanged, and the card shows no note.
    const summary = summariseWorldActivity([row("Egypt", 2, 20), row("Germany", 1, 5)]);

    expect(summary.totalOrders).toBe(3);
    expect(summary.totalVisitors).toBe(25);
    expect(summary.unplacedRows).toEqual([]);
    expect(summary.unplacedOrders).toBe(0);
  });

  it("reads a missing list as zero rather than throwing", () => {
    for (const empty of [undefined, null, []]) {
      const summary = summariseWorldActivity(empty as any);
      expect(summary.totalOrders).toBe(0);
      expect(summary.totalVisitors).toBe(0);
      expect(summary.placeableRows).toEqual([]);
    }
  });
});
