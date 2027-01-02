// The plan for moving a zone's coverage from the carrier's governorate ids onto places.
//
// Kept out of the runner so a spec can drive it: the runner owns the argv, the database client and the
// exit code, and this owns what the rows mean and what would be written. Nothing here touches a
// database - the caller reads the rows and writes the plan - so the population logic is a pure function
// of the rows, which is the only way a case can prove what the script would do before it does it.
import {
  locationsFromGovernorateIds,
  readZoneCoverage,
  type ShippingPlace,
} from "../../packages/utils/shipping-places";

export type ZoneRow = {
  key: string;
  ownerShopId: string | null;
  governorateIds: number[] | null;
  locations: unknown;
};

export type Plan = {
  /** Platform rows with no places yet, and the places their ids become. */
  migrate: Array<{ key: string; places: ShippingPlace[] }>;
  /** Rows that already carry places, so a second run writes nothing. */
  already: string[];
  /** A shop's own rows, which the seller editor migrates rather than this script. */
  shopRows: string[];
  /** Rows whose column holds something that is not a list of places. A person decides these. */
  unreadable: Array<{ key: string; why: string }>;
};

/**
 * What this run would do, from the rows as they are.
 *
 * Three states and no fourth: a row with no places (migrate), a row with readable places (already), and
 * a row with a value that is not a list of places. The last one is not "empty" and not "absent" - it is
 * a row no writer in this tree produces, and writing over it would destroy whatever a person meant by
 * it, so it is reported and left alone.
 *
 * "No places" is read as the field being absent rather than as a query for null: a filter on an absent
 * optional column matches nothing on a row that never carried it, so a `where` for it would find the
 * rows written as an explicit null and miss every row the migration exists for.
 */
export const planMigration = (rows: ZoneRow[]): Plan => {
  const plan: Plan = { migrate: [], already: [], shopRows: [], unreadable: [] };
  for (const row of rows) {
    if (row.locations === null || row.locations === undefined) {
      if (row.ownerShopId) plan.shopRows.push(row.key);
      else plan.migrate.push({ key: row.key, places: locationsFromGovernorateIds(row.governorateIds) });
      continue;
    }
    // The same three states the audit counts, read by the same function: a row is declined here exactly
    // when it would hold the not-yet-migrated count up, so the script and the dashboard cannot disagree
    // about which rows are unaccounted for.
    const coverage = readZoneCoverage(row);
    if (coverage.state === "unreadable") {
      plan.unreadable.push({
        key: row.key,
        why: `locations is not a list of places: ${JSON.stringify(row.locations)}`,
      });
      continue;
    }
    plan.already.push(row.key);
  }
  return plan;
};
