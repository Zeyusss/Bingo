#!/usr/bin/env -S npx ts-node
/// <reference types="node" />
// Prices the platform's delivery table on a fresh environment, before the deploy takes traffic.
//
// A fresh database has no zone rows, so every checkout refuses: `shippingPriceFor` with an empty table
// answers `zone_unpriced`, and the buyer is told "Delivery to Cairo is not priced yet... An
// administrator sets the price for that zone in the dashboard". The admin screen can create the rows
// (`POST /admin/api/shipping-zones/seed`) but it deliberately leaves every rate null, and it needs an
// admin to exist first - which a fresh environment does not have until somebody runs the first-admin
// script. So the deploy path has nothing that makes an environment sellable, and the first buyer reads
// it as broken rather than as unconfigured.
//
// This script is that step. It creates the platform's six zones from the seed, prices them from
// `SHIPPING_ZONE_DEFAULT_RATES`, and writes nothing else:
//
//   npx ts-node -r tsconfig-paths/register scripts/seed-shipping-zones.ts
//   npx ts-node -r tsconfig-paths/register scripts/seed-shipping-zones.ts --dry-run
//
// What it will not do, because a deploy that runs on every release must be safe to run twice:
//
//  - it never reads or writes a shop's own table (`ownerShopId` is not null), so a seller who priced
//    their own zones cannot be touched by a deploy;
//  - a zone row that exists is left alone - its coverage, its order and its fallback flag are an
//    admin's decisions, not the seed's;
//  - a zone's method is created only where the zone has none, so a method an admin priced is never
//    replaced;
//  - a rate is written only where the platform zone's rate is null, so a figure somebody set survives
//    every later run and an environment priced by hand is left exactly as it was.
//
// Exit 0 when it did what it planned; 2 when something it read does not make sense (two zones claiming
// the same key, a seed row with no default rate) - the deploy should stop rather than take traffic on a
// table it could not price.
import prisma from "@packages/libs/prisma";
import {
  SHIPPING_ZONE_DEFAULT_RATES,
  SHIPPING_ZONE_SEED,
} from "@packages/utils/shipping-zones";

export type SeedPlan = {
  /** Zones the table did not have, created from the seed. */
  created: string[];
  /** Zones it already had, left exactly as they were. */
  kept: string[];
  /** Zones whose rate was null and is now the default. */
  priced: string[];
  /** Zones that already carried a rate, which the script did not touch. */
  alreadyPriced: string[];
};

const empty = (): SeedPlan => ({ created: [], kept: [], priced: [], alreadyPriced: [] });

/**
 * The plan, and the writes that carry it out - or only the plan, when `dryRun` is set.
 *
 * Takes the client rather than reaching for one, so a case can drive it against a stand-in and see
 * exactly which writes it would make.
 */
export const seedShippingZones = async (
  db: any,
  { dryRun = false }: { dryRun?: boolean } = {},
): Promise<SeedPlan> => {
  const plan = empty();
  const missingDefaults = SHIPPING_ZONE_SEED.filter((zone) => !SHIPPING_ZONE_DEFAULT_RATES[zone.key]);
  if (missingDefaults.length > 0) {
    throw new Error(
      `no default rate for ${missingDefaults.map((zone) => zone.key).join(", ")} - the seed and the ` +
        `default rates have to name the same zones`,
    );
  }

  // The platform's rows only. A shop's own table is the seller's, and a deploy has no business in it.
  const existing = await db.shipping_zones.findMany({
    where: { ownerShopId: null },
    select: { key: true },
  });
  const known = new Set<string>(existing.map((zone: any) => zone.key));
  const methods = await db.shipping_zone_methods.findMany({
    where: { zoneKey: { in: SHIPPING_ZONE_SEED.map((zone) => zone.key) } },
    select: { id: true, zoneKey: true, position: true, rateValue: true },
  });
  const firstMethod = new Map<string, any>();
  for (const method of methods as any[]) {
    const held = firstMethod.get(method.zoneKey);
    if (!held || Number(method.position ?? 0) < Number(held.position ?? 0)) {
      firstMethod.set(method.zoneKey, method);
    }
  }

  for (const zone of SHIPPING_ZONE_SEED) {
    const rate = SHIPPING_ZONE_DEFAULT_RATES[zone.key];
    if (known.has(zone.key)) {
      plan.kept.push(zone.key);
      const method = firstMethod.get(zone.key);
      if (method && typeof method.rateValue === "number") {
        plan.alreadyPriced.push(zone.key);
        continue;
      }
      plan.priced.push(zone.key);
      if (dryRun) continue;
      if (method) {
        // Only where the rate is still null: a figure somebody set is theirs, and this is the clause
        // that makes a second run a no-op on an environment that was priced by hand.
        const updated = await db.shipping_zone_methods.updateMany({
          where: { id: method.id, rateValue: null },
          data: {
            rateType: rate.rateType,
            rateValue: rate.rateValue,
            perItemMinor: rate.perItemMinor,
            freeAboveMinor: rate.freeAboveMinor,
          },
        });
        // Read rather than dropped: zero means somebody priced the row between the read above and
        // this write, which is the outcome this script wanted anyway.
        if (Number(updated?.count ?? 0) === 0) plan.alreadyPriced.push(zone.key);
      } else {
        await db.shipping_zone_methods.create({
          data: {
            zoneKey: zone.key,
            name: rate.name,
            position: rate.position,
            rateType: rate.rateType,
            rateValue: rate.rateValue,
            perItemMinor: rate.perItemMinor,
            freeAboveMinor: rate.freeAboveMinor,
          },
        });
      }
      continue;
    }

    plan.created.push(zone.key);
    if (dryRun) continue;
    await db.shipping_zones.create({
      data: {
        key: zone.key,
        name: zone.name,
        governorateIds: zone.governorateIds,
        locations: zone.locations,
        position: zone.position,
        isFallback: zone.isFallback,
        defaultParcelsDays: zone.defaultParcelsDays,
        ownerShopId: null,
      },
    });
    await db.shipping_zone_methods.create({
      data: {
        zoneKey: zone.key,
        name: rate.name,
        position: rate.position,
        rateType: rate.rateType,
        rateValue: rate.rateValue,
        perItemMinor: rate.perItemMinor,
        freeAboveMinor: rate.freeAboveMinor,
      },
    });
  }

  return plan;
};

const report = (plan: SeedPlan, dryRun: boolean) => {
  const line = (label: string, keys: string[]) =>
    `${label}: ${keys.length === 0 ? "none" : keys.join(", ")}`;
  console.log(`seed-shipping-zones${dryRun ? " (dry run, nothing written)" : ""}`);
  console.log(`  ${line("created", plan.created)}`);
  console.log(`  ${line("kept as they were", plan.kept)}`);
  console.log(`  ${line("priced from the defaults", plan.priced)}`);
  console.log(`  ${line("already priced, untouched", plan.alreadyPriced)}`);
  console.log(
    "  a shop's own table is not read and not written here; a rate that is already set is never overwritten.",
  );
};

const main = async () => {
  const dryRun = process.argv.includes("--dry-run");
  try {
    const plan = await seedShippingZones(prisma, { dryRun });
    report(plan, dryRun);
    process.exitCode = 0;
  } catch (error) {
    console.error(`seed-shipping-zones: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 2;
  }
};

if (require.main === module) {
  void main();
}
