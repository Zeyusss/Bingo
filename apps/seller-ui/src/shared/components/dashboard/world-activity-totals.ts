// The numbers the "Customer Orders Distribution" card prints (row 266).
//
// The card's headline says "Global order activity ... N orders from M visitors",
// and it used to add up the rows the server had already filtered to the countries
// its coordinate table knows. A country missing from that table was in neither
// the total nor the list, and nothing said so, so the total read as complete.
//
// The server now sends a row for every country with a visitor or an order, with
// `placeable: false` and null coordinates for the ones the map cannot plot. This
// sums all of them, and keeps the unplaceable ones separate so the card can name
// them: the map shows what it can place, the totals cover everything.
export interface WorldActivityRow {
  country: string;
  orders: number;
  visitors: number;
  placeable: boolean;
}

export interface WorldActivitySummary<T extends WorldActivityRow = WorldActivityRow> {
  totalOrders: number;
  totalVisitors: number;
  // The caller's own row type, so the map keeps its coordinates and the list
  // keeps its cities: this splits the rows, it does not reshape them.
  placeableRows: T[];
  unplacedRows: T[];
  unplacedOrders: number;
  unplacedVisitors: number;
}

export const summariseWorldActivity = <T extends WorldActivityRow>(
  rows: T[] | undefined | null,
): WorldActivitySummary<T> => {
  const all = Array.isArray(rows) ? rows : [];
  const placeableRows = all.filter((row) => row.placeable);
  const unplacedRows = all.filter((row) => !row.placeable);

  return {
    // Every row, placed or not: the label says global, so the number is global.
    totalOrders: all.reduce((sum, row) => sum + (row.orders || 0), 0),
    totalVisitors: all.reduce((sum, row) => sum + (row.visitors || 0), 0),
    placeableRows,
    unplacedRows,
    unplacedOrders: unplacedRows.reduce((sum, row) => sum + (row.orders || 0), 0),
    unplacedVisitors: unplacedRows.reduce((sum, row) => sum + (row.visitors || 0), 0),
  };
};

// "1 city", "2 cities". The card printed "1 cities" in three places: the Top
// Country card, the map tooltip and the country list. In a small shop most
// countries have one city, so the grammar error was the common case.
export const countLabel = (count: number, one: string, many: string): string =>
  `${(count || 0).toLocaleString()} ${count === 1 ? one : many}`;

// The device's name as the seller reads it. The Top Device card printed the row's
// `id` ("mobile") while the line under it printed the `label` ("Mobile: 60%"), so
// the same device was named two ways in one card. The label wins; the id is the
// fallback for a row written before labels existed.
export const deviceName = (device?: { id?: string; label?: string } | null): string =>
  device?.label || device?.id || "";
