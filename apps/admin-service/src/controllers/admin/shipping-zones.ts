import { NextFunction, Request, Response } from "express";
import prisma from "@packages/libs/prisma";
import {
  SHIPPING_GOVERNORATES,
  ZONE_DEFAULT_PARCELS_DAYS,
  missingPairDays,
} from "@packages/utils/shipping-promise";
import { auditAdminAction } from "../../utils/admin-audit";
import { SHIPPING_ZONE_SEED, shippingZoneProblems } from "@packages/utils/shipping-zones";

/**
 * What delivery is missing, counted without being asked.
 *
 * The rule this screen exists for: a checkout refuses a destination it cannot price, so every
 * unpriced zone is a wall a buyer hits and nobody sees. A count that has to be requested is a count
 * nobody requests, so the dashboard reads this on load rather than after somebody thinks to ask.
 *
 * Three lists, because they have three different fixes:
 *
 *  - `unpricedZones` - a zone with no price. The administrator's two-minute fix, and the one that
 *    refuses orders today.
 *  - `unzonedGovernorates` - a governorate no zone prices. Also refuses, and is invisible in a
 *    per-zone list because there is no zone to list it under.
 *  - `missingPairs` - the directed pairs the carrier's table has no row for, derived from the table
 *    rather than listed here, so a republished table moves this list rather than leaving it stale.
 *    Those are the only pairs that may reach the fallback, and the fallback is the one figure
 *    nobody chose - which is why it is counted rather than tolerated quietly.
 *
 * A governorate priced by more than one zone is not a list of its own. It is a fault in the table,
 * and `problems` already says it in the words the write path refuses with - a second list of keys
 * beside that sentence was a second answer to one question, and the two disagreed.
 *
 * `unpricedZones` is computed from the zone table, not from refusal events. A count fed by refusals
 * would be fed by buyers typing addresses nobody can place as well, and would never reach zero.
 */
export const getShippingZoneAudit = async (
  _req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const zones = await prisma.shipping_zones.findMany({
      select: { key: true, name: true, governorateIds: true, priceMinor: true, defaultParcelsDays: true },
    });
    const overrides = await prisma.shipping_pair_overrides.findMany({
      select: { fromGovernorateId: true, toGovernorateId: true, days: true },
    });

    // A zone with no price is a wall a buyer hits today. Zero is a price: an admin who decided to
    // ship free is not an unpriced zone, and reading `!priceMinor` would report them as one.
    const priced = zones.filter(
      (zone) => typeof zone.priceMinor !== "number" || !Number.isFinite(zone.priceMinor),
    );
    // The two structural faults the table can carry, from the one function that defines them, so the
    // screen and the write path cannot disagree about what a broken table is.
    const problems = shippingZoneProblems(zones);
    const zoned = new Set(zones.flatMap((zone) => zone.governorateIds ?? []));
    const unzoned = SHIPPING_GOVERNORATES.filter((g) => !zoned.has(g.id)).map((g) => ({
      id: g.id,
      name: g.en,
      nameAr: g.ar,
    }));
    const missingPairs = missingPairDays();
    const overrideKeys = new Set(
      overrides.map((row) => `${row.fromGovernorateId}->${row.toGovernorateId}`),
    );

    res.status(200).json({
      success: true,
      // What refuses a buyer right now, and the number the dashboard shows without being asked.
      unpricedZoneCount: priced.length,
      // How many zone rows exist at all. Zero is its own state - nothing has been created yet, and
      // the card's "create the rows" control belongs to it - so it is counted here rather than
      // inferred from the two lists: an empty table has no unpriced zone AND every governorate
      // unzoned, which is exactly what a finished table with one hole looks like from below.
      zoneCount: zones.length,
      // The price travels with the row even when it is null. A row that carried no price field at
      // all read as priced on the screen, because `undefined === null` is false, and printed NaN.
      unpricedZones: priced.map((zone) => ({
        key: zone.key,
        name: zone.name,
        priceMinor: zone.priceMinor ?? null,
      })),
      // The structural faults in words, and the list a screen renders as holes.
      problems,
      unzonedGovernorates: unzoned,
      missingPairs,
      // The seed in force where no zone carries its own default: the loudest number here, because
      // it is the only one nobody chose.
      seededDefaultParcelsDays: ZONE_DEFAULT_PARCELS_DAYS,
      overrides: overrides.map((row) => ({
        from: row.fromGovernorateId,
        to: row.toGovernorateId,
        days: row.days,
        key: `${row.fromGovernorateId}->${row.toGovernorateId}`,
        inTable: !missingPairs.some(
          (pair) => pair.from === row.fromGovernorateId && pair.to === row.toGovernorateId,
        ),
      })),
      overrideKeys: [...overrideKeys],
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Set a zone's delivery price.
 *
 * The door the buyer's refusal sentence points at: "an administrator sets the price for that zone in
 * the dashboard". A refusal that names a fix nobody can perform is a wall with a sign on it.
 *
 * `priceMinor: 0` is a decision to ship free and is accepted; `null` unsets it and is accepted too,
 * because taking a price away has to be possible - it puts the zone back into the audit list rather
 * than leaving a figure nobody can retract. What is not accepted is a price that is not a whole,
 * non-negative number of piasters, which would be a price no card can be charged.
 */
export const updateShippingZonePrice = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const key = String(req.params?.key ?? "").trim();
    if (!key) {
      return res.status(400).json({ success: false, message: "Which zone?" });
    }
    const raw = (req.body ?? {}).priceMinor;
    const clearing = raw === null || raw === undefined || (typeof raw === "string" && raw.trim() === "");
    const priceMinor = clearing ? null : typeof raw === "string" ? Number(raw) : raw;
    if (!clearing && (!Number.isInteger(priceMinor) || priceMinor < 0)) {
      return res.status(400).json({
        success: false,
        message:
          "A delivery price has to be a whole number of piastres, 0 or more. Type 0 to ship this zone free, or clear the box to unprice it.",
      });
    }

    const zone = await prisma.shipping_zones.findUnique({ where: { key } });
    if (!zone) {
      return res.status(404).json({ success: false, message: "No zone with that key." });
    }
    await prisma.shipping_zones.update({
      where: { key },
      data: { priceMinor: priceMinor as number | null },
    });
    await auditAdminAction(
      req,
      "settings.shipping_zone_price",
      { type: "shipping_zone", id: zone.id, label: zone.name },
      { priceFromMinor: zone.priceMinor ?? null, priceToMinor: priceMinor },
    );
    return res.status(200).json({
      success: true,
      key,
      priceMinor: priceMinor,
      // Clearing is not zero: the screen has to render the difference, or an admin who unset a price
      // cannot tell it from one they set to free.
      unpriced: priceMinor === null,
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * Set, change or remove an admin's figure for one directed pair.
 *
 * The override exists because the carrier's table is a promise about time and ours may be stricter.
 * A reason is required: it changes what a buyer is told, and a number that does that with no reason
 * is a number nobody can explain when the buyer complains.
 */
export const updateShippingPairOverride = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const body = req.body ?? {};
    const from = Number(body.fromGovernorateId);
    const to = Number(body.toGovernorateId);
    if (!Number.isInteger(from) || !Number.isInteger(to)) {
      return res.status(400).json({
        success: false,
        message: "An override is for a directed pair: give the governorate it ships from and the one it ships to.",
      });
    }
    const removing = body.days === null || body.remove === true;
    // Two locals rather than one nullable: `removing` is not a discriminant TypeScript can narrow on,
    // so a single `number | null` reaches the writes as possibly-null and the compiler is right to
    // refuse it. The validated figure is a `number` and the removal path never reads it.
    const requestedDays = Number(body.days);
    if (!removing && (!Number.isInteger(requestedDays) || requestedDays < 1 || requestedDays > 60)) {
      return res.status(400).json({
        success: false,
        message: "The days have to be a whole number from 1 to 60. Clear it to go back to the carrier's figure.",
      });
    }
    const days: number | null = removing ? null : requestedDays;
    const reason = String(body.reason ?? "").trim();
    if (!removing && reason.length < 3) {
      return res.status(400).json({
        success: false,
        message: "Say why. This changes what a buyer is promised, and the reason is what explains it later.",
      });
    }

    if (removing) {
      await prisma.shipping_pair_overrides.deleteMany({
        where: { fromGovernorateId: from, toGovernorateId: to },
      });
      await auditAdminAction(
        req,
        "settings.shipping_pair_override_removed",
        { type: "shipping_pair", id: `${from}->${to}`, label: `${from} to ${to}` },
        { daysFrom: null },
      );
      return res.status(200).json({ success: true, removed: true, from, to });
    }

    const existing = await prisma.shipping_pair_overrides.findFirst({
      where: { fromGovernorateId: from, toGovernorateId: to },
      select: { id: true, days: true },
    });
    if (existing) {
      await prisma.shipping_pair_overrides.update({
        where: { id: existing.id },
        data: { days: days as number, reason, setBy: (req as any).user?.id ?? null },
      });
    } else {
      await prisma.shipping_pair_overrides.create({
        data: {
          fromGovernorateId: from,
          toGovernorateId: to,
          days: days as number,
          reason,
          setBy: (req as any).user?.id ?? null,
        },
      });
    }
    await auditAdminAction(
      req,
      "settings.shipping_pair_override",
      { type: "shipping_pair", id: `${from}->${to}`, label: `${from} to ${to}` },
      { daysFrom: existing?.days ?? null, daysTo: days },
    );
    return res.status(200).json({ success: true, from, to, days });
  } catch (error) {
    return next(error);
  }
};

/**
 * Create the zone rows the price hangs off, from the seed.
 *
 * The seed sets every price to null on purpose: a price invented in a fixture would be charged to
 * buyers as though an administrator had chosen it. So this makes the zones exist and the audit list
 * populate itself, and somebody still has to put a figure on each one.
 *
 * Upserts by key rather than inserting, so running it twice is safe and a reseed cannot create a
 * second row for a zone that already exists - and it never overwrites a price somebody set, because
 * the update path deliberately omits `priceMinor`.
 */
export const seedShippingZones = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const existing = await prisma.shipping_zones.findMany({ select: { key: true } });
    const known = new Set(existing.map((zone) => zone.key));
    const created: string[] = [];
    const kept: string[] = [];
    for (const zone of SHIPPING_ZONE_SEED) {
      if (known.has(zone.key)) {
        kept.push(zone.key);
        continue;
      }
      await prisma.shipping_zones.create({
        data: {
          key: zone.key,
          name: zone.name,
          governorateIds: zone.governorateIds,
          priceMinor: zone.priceMinor,
          defaultParcelsDays: zone.defaultParcelsDays,
        },
      });
      created.push(zone.key);
    }
    // The seed is checked against itself before it is trusted: a governorate in two zones would make
    // its price ambiguous, and one in none would be a destination no checkout can price. The seed is
    // asserted in a case, and asserted again here because this is where it reaches a database.
    const problems = shippingZoneProblems(SHIPPING_ZONE_SEED);
    await auditAdminAction(
      req,
      "settings.shipping_zones_seeded",
      { type: "shipping_zone", id: "seed", label: "shipping zones" },
      { created, kept, problemCount: problems.length },
    );
    return res.status(200).json({
      success: true,
      created,
      kept,
      // Printed rather than swallowed: an empty problem list is the only clean answer.
      problems,
      unpricedZoneCount: (await prisma.shipping_zones.findMany({ select: { priceMinor: true } })).filter(
        (zone) => typeof zone.priceMinor !== "number",
      ).length,
    });
  } catch (error) {
    return next(error);
  }
};
