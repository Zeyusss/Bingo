#!/usr/bin/env -S npx ts-node
/// <reference types="node" />
// One-time move: a zone's coverage from the carrier's governorate ids onto places.
//
// A zone's coverage is a list of places now (`shipping_zones.locations`) - a governorate, a country, a
// continent, a postcode, mixed - because one list of the carrier's ids cannot say "all of Egypt" or "the
// postcodes that start 44", and a second country would need a second list and a second matcher. The read
// prefers that field whenever it is present and falls back to `governorateIds` only when it is absent,
// so every row that has not been migrated still prices exactly as it did.
//
//   npx ts-node -r tsconfig-paths/register scripts/backfill-shipping-zone-locations.ts
//   npx ts-node -r tsconfig-paths/register scripts/backfill-shipping-zone-locations.ts --apply
//
// Report-only is the default: a script that writes to a table checkout reads does not write because
// somebody ran it to look. The plan is printed in full, with the count first, because a backfill whose
// target population is empty is a different object from one that moves history, and the cut's body
// should say which one it was.
//
// What it writes, and only this: `locations` on a platform row whose column is absent, computed from
// that row's own `governorateIds` by the same function the seed uses (`locationsFromGovernorateIds`), so
// a migrated row and a seeded row hold the same list for the same coverage.
//
// Idempotent by construction: the population is the rows whose `locations` is absent, and a row this run
// wrote is not in it any more. The run proves it rather than asserting it - after applying, it plans
// again and refuses to exit 0 unless the second plan is empty.
//
// What it deliberately does not do:
//   - It does not delete `governorateIds`. That column is the fallback read and the audit's meter for one
//     release, and the count reaching zero is the evidence for dropping it - evidence this script would
//     destroy by clearing the column it just read.
//   - It does not touch a shop's rows. The platform table is the only one that prices a checkout today;
//     a seller's zones are migrated by the cut that gives them an editor, where the keys and the
//     coverage are the shop's own.
//   - It writes no other column: no rate, no position, no fallback flag, no promise default.
//
// The population is read in one query and filtered in memory, which is right at this size (a handful of
// rows) and is also the only correct shape here: a filter on an absent optional column matches nothing
// on a row that never carried it, so `where: { locations: null }` would find the rows that were written
// as an explicit null and miss every row the migration exists for.
//
// Exit: 0 when every row was planned, already migrated, or a shop's row; 2 when a row carries a
// `locations` value this module cannot read, which is a person's decision rather than a repair.
import { PrismaClient } from "@prisma/client";
import { planMigration, type Plan, type ZoneRow } from "./lib/shipping-zone-locations";

const printPlan = (plan: Plan, rowsRead: number) => {
  console.log(
    `shipping zone locations: ${rowsRead} rows read, ${plan.migrate.length} to migrate, ${plan.already.length} already on places, ${plan.shopRows.length} shop rows skipped, ${plan.unreadable.length} unreadable`,
  );
  for (const entry of plan.migrate) {
    const count = entry.places.length;
    console.log(`  ${entry.key}: ${count} governorate${count === 1 ? "" : "s"} -> ${count} place${count === 1 ? "" : "s"}`);
  }
  for (const key of plan.already) console.log(`  ${key}: already carries places`);
  for (const key of plan.shopRows) console.log(`  ${key}: a shop's row, skipped - the seller editor migrates it`);
  for (const entry of plan.unreadable) console.log(`  ${entry.key}: DECLINED - ${entry.why}`);
};

const readRows = async (prisma: PrismaClient): Promise<ZoneRow[]> =>
  (await prisma.shipping_zones.findMany({
    select: { key: true, ownerShopId: true, governorateIds: true, locations: true },
    orderBy: { position: "asc" },
  })) as ZoneRow[];

const prisma = new PrismaClient();

const main = async (): Promise<number> => {
  const apply = process.argv.includes("--apply");
  const rows = await readRows(prisma);
  const plan = planMigration(rows);
  printPlan(plan, rows.length);

  if (!apply) {
    if (plan.migrate.length > 0) console.log("Report only. Re-run with --apply to write these rows.");
    return plan.unreadable.length > 0 ? 2 : 0;
  }

  for (const entry of plan.migrate) {
    await prisma.shipping_zones.update({ where: { key: entry.key }, data: { locations: entry.places } });
  }
  console.log(`wrote ${plan.migrate.length} rows`);

  // The proof of idempotency, and the reason this is safe to run twice: plan again from the table as it
  // now is rather than from the arrays the first plan used. A row this run failed to write is in the
  // second plan, and the run says which one instead of reporting success.
  const second = planMigration(await readRows(prisma));
  if (second.migrate.length > 0) {
    console.error(
      `after applying, ${second.migrate.length} rows still carry no places: ${second.migrate.map((entry) => entry.key).join(", ")}`,
    );
    return 1;
  }
  console.log("second plan is empty: every platform row carries its places");
  return plan.unreadable.length > 0 ? 2 : 0;
};

main()
  .then(async (code) => {
    await prisma.$disconnect();
    process.exit(code);
  })
  .catch(async (error) => {
    await prisma.$disconnect();
    console.error("backfill-shipping-zone-locations failed:", error);
    process.exit(1);
  });
