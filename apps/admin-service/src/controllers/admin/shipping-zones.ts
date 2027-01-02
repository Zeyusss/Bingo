import { NextFunction, Request, Response } from "express";
import prisma from "@packages/libs/prisma";
import {
  SHIPPING_GOVERNORATES,
  ZONE_DEFAULT_PARCELS_DAYS,
  missingPairDays,
} from "@packages/utils/shipping-promise";
import {
  locationsFromGovernorateIds,
  readZoneCoverage,
  zoneLocations,
} from "@packages/utils/shipping-places";
import { auditAdminAction } from "../../utils/admin-audit";
import {
  PERCENT_BASIS_POINTS,
  SHIPPING_ZONE_SEED,
  isShippingRateType,
  orderedZones,
  shippingZoneFaults,
  shippingZoneProblems,
  type ShippingRateType,
} from "@packages/utils/shipping-zones";

/**
 * What delivery is missing, counted without being asked.
 *
 * The rule this screen exists for: a checkout refuses a destination it cannot price, so every zone
 * with no rate is a wall a buyer hits and nobody sees. A count that has to be requested is a count
 * nobody requests, so the dashboard reads this on load rather than after somebody thinks to ask.
 *
 * The lists, because they have different fixes:
 *
 *  - every zone, in the order it is tried, with the rate its first method charges. The screen edits
 *    them here, so the rows it edits and the rows the count is computed from are one read.
 *  - `unpricedZoneCount` - a zone whose first method has no figure. The administrator's two-minute
 *    fix, and the one that refuses orders today.
 *  - `unzonedGovernorates` - a governorate no zone covers. Also refuses when there is no fallback
 *    zone to price it, and invisible in a per-zone list because there is no zone to list it under.
 *  - `missingPairs` - the directed pairs the carrier's table has no row for, derived from the table
 *    rather than listed here, so a republished table moves this list rather than leaving it stale.
 *
 * Overlap between zones is not a list and not a fault: zones are tried in order and the first one
 * covering the address wins, which is how a narrow zone is put above a wide one.
 */
export const getShippingZoneAudit = async (
  _req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const [zones, methods, overrides] = await Promise.all([
      prisma.shipping_zones.findMany({
        // The platform's table only: a seller's own zones live in the same collection and are that
        // shop's to edit, not the dashboard's.
        where: { ownerShopId: null },
        select: {
          key: true,
          name: true,
          governorateIds: true,
          locations: true,
          position: true,
          isFallback: true,
          defaultParcelsDays: true,
        },
      }),
      prisma.shipping_zone_methods.findMany({
        select: {
          zoneKey: true,
          name: true,
          position: true,
          rateType: true,
          rateValue: true,
          perItemMinor: true,
          freeAboveMinor: true,
        },
      }),
      prisma.shipping_pair_overrides.findMany({
        select: { fromGovernorateId: true, toGovernorateId: true, days: true },
      }),
    ]);

    const ordered = orderedZones(zones);
    const methodsByZone = new Map<string, typeof methods>();
    for (const method of methods) {
      const bucket = methodsByZone.get(method.zoneKey);
      if (bucket) bucket.push(method);
      else methodsByZone.set(method.zoneKey, [method]);
    }
    const firstMethod = (key: string) => {
      const bucket = methodsByZone.get(key) ?? [];
      if (bucket.length === 0) return null;
      return [...bucket].sort((a, b) => Number(a.position ?? 0) - Number(b.position ?? 0))[0];
    };

    // A zone is priced when its FIRST method carries a figure, because that is the method checkout
    // charges. A second method priced while the first is not is still a zone nobody can buy from, and
    // reading "any method is priced" would report it as fine.
    const rows = ordered.map((zone) => {
      const method = firstMethod(zone.key);
      const priced =
        !!method && typeof method.rateValue === "number" && Number.isFinite(method.rateValue);
      return {
        key: zone.key,
        name: zone.name,
        governorateIds: zone.governorateIds ?? [],
        // What the zone covers, in the shape the picker will edit: read through `zoneLocations` so a row
        // still on the ids answers with the same places a migrated row does, and the screen never has to
        // know which of the two columns a row happens to carry.
        locations: zoneLocations(zone),
        position: zone.position ?? 0,
        isFallback: zone.isFallback === true,
        methodCount: (methodsByZone.get(zone.key) ?? []).length,
        priced,
        rate: method
          ? {
              name: method.name,
              rateType: method.rateType,
              rateValue: method.rateValue ?? null,
              perItemMinor: method.perItemMinor ?? null,
              freeAboveMinor: method.freeAboveMinor ?? null,
            }
          : null,
      };
    });

    // The faults split the way the screen reads them: a structural fault is one sentence, and a
    // governorate no zone covers is a count and a list. Sending the coverage gap as twenty-seven
    // sentences is what made an untouched table read as a wall of amber, so the payload carries the
    // rows and the screen writes the sentence.
    const faults = shippingZoneFaults(zones);
    const problems = faults.structural;
    const unzoned = faults.uncovered.map((g) => ({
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
      unpricedZoneCount: rows.filter((row) => !row.priced).length,
      // How many zone rows exist at all. Zero is its own state - nothing has been created yet, and
      // the card's "create the rows" control belongs to it - so it is counted here rather than
      // inferred from the lists: an empty table has no unpriced zone AND every governorate unzoned,
      // which is exactly what a finished table with one hole looks like from below.
      zoneCount: rows.length,
      // The rows this platform's coverage cannot be stated from: the ones still carrying only the
      // carrier's governorate ids, and the ones whose column holds something that is not a list of
      // places. This is the migration's own meter - it reaching zero is the evidence that the fallback
      // read in `zoneLocations` can be deleted, rather than an assumption that every row was migrated -
      // so a row nobody can read holds it up too. That row is the one that most needs to: it is priced
      // from its ids today and would be priced from nothing the moment the fallback went.
      //
      // Counted from the column and not from a query, because a filter on an absent optional field
      // matches nothing on a row that never carried it - the row that most needs counting.
      notMigratedZoneCount: zones.filter((zone) => readZoneCoverage(zone).state !== "places").length,
      hasFallback: rows.some((row) => row.isFallback),
      zones: rows,
      // The carrier's own governorate list, so the screen can offer coverage without shipping the
      // 729-pair table to a browser: a zone's coverage is picked from this list.
      governorates: SHIPPING_GOVERNORATES.map((governorate) => ({
        id: governorate.id,
        name: governorate.en,
        nameAr: governorate.ar,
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

/** A whole, non-negative figure of piastres, or null when the value is absent or blank. */
const readMinor = (raw: unknown): { value: number | null } | { refusal: string } => {
  if (raw === null || raw === undefined || (typeof raw === "string" && raw.trim() === "")) {
    return { value: null };
  }
  const value = typeof raw === "string" ? Number(raw) : raw;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    return { refusal: "A figure here has to be a whole number of piastres, 0 or more." };
  }
  return { value };
};

/** The governorate ids an admin named, deduped and checked against the carrier's own list. */
const readGovernorateIds = (raw: unknown): { value: number[] } | { refusal: string } => {
  if (raw === undefined) return { value: [] };
  if (!Array.isArray(raw)) {
    return { refusal: "The governorates a zone covers arrive as a list of the carrier's ids." };
  }
  const known = new Set(SHIPPING_GOVERNORATES.map((g) => g.id));
  const ids: number[] = [];
  for (const entry of raw) {
    const id = typeof entry === "string" ? Number(entry) : entry;
    if (typeof id !== "number" || !Number.isInteger(id) || !known.has(id)) {
      return { refusal: `There is no governorate with id ${String(entry)} in the carrier's table.` };
    }
    if (!ids.includes(id)) ids.push(id);
  }
  return { value: ids };
};

/**
 * Renumber the zones 0..n-1 in the order they should be tried.
 *
 * Positions are written by the server and never typed, so two rows cannot share one and make the
 * answer depend on row order. Six updates, once per change to the list - cheap enough that a
 * transaction around a move buys nothing.
 */
const renumberZones = async (keysInOrder: string[]) => {
  for (let index = 0; index < keysInOrder.length; index += 1) {
    await prisma.shipping_zones.update({
      where: { key: keysInOrder[index] },
      data: { position: index },
    });
  }
};

/**
 * Set the rate one zone's delivery charges.
 *
 * The door the buyer's refusal sentence points at: "an administrator sets a rate for that zone in the
 * dashboard". A refusal that names a fix nobody can perform is a wall with a sign on it.
 *
 * The rate is written onto the zone's FIRST method, creating that method when the zone has none: a
 * zone's price has to hang off a method, and a screen that edits "the zone's rate" is editing the one
 * method checkout charges. A second method - express, pickup - is a later cut with its own control.
 *
 * `rateValue: 0` is a decision to ship free and is accepted; `null` unsets it and is accepted too,
 * because taking a rate away has to be possible - it puts the zone back into the audit list rather
 * than leaving a figure nobody can retract.
 */
export const updateShippingZoneRate = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const key = String(req.params?.key ?? "").trim();
    if (!key) {
      return res.status(400).json({ success: false, message: "Which zone?" });
    }
    const body = req.body ?? {};
    const rateTypeRaw = body.rateType;
    const rateType: ShippingRateType | null =
      rateTypeRaw === undefined || rateTypeRaw === null || rateTypeRaw === ""
        ? null
        : isShippingRateType(rateTypeRaw)
          ? rateTypeRaw
          : null;
    if (rateTypeRaw !== undefined && rateTypeRaw !== null && rateTypeRaw !== "" && !rateType) {
      return res.status(400).json({
        success: false,
        message: 'A rate is either "flat", a number of piastres, or "percent", a share of the order.',
      });
    }

    const value = readMinor(body.rateValue);
    if ("refusal" in value) {
      return res.status(400).json({
        success: false,
        message: `${value.refusal} Type 0 to ship this zone free, or clear the box to leave it unpriced.`,
      });
    }
    const perItem = readMinor(body.perItemMinor);
    if ("refusal" in perItem) {
      return res.status(400).json({ success: false, message: `Per item: ${perItem.refusal}` });
    }
    const freeAbove = readMinor(body.freeAboveMinor);
    if ("refusal" in freeAbove) {
      return res.status(400).json({ success: false, message: `Free above: ${freeAbove.refusal}` });
    }
    // A percentage is stored in basis points, so the ceiling is the whole order - 100%. A figure
    // above it is a delivery fee larger than the goods, which no screen should be able to save.
    if ((rateType ?? "flat") === "percent" && value.value !== null && value.value > PERCENT_BASIS_POINTS) {
      return res.status(400).json({
        success: false,
        message: "A percentage rate cannot be more than 100% of the order's goods.",
      });
    }

    const zone = await prisma.shipping_zones.findFirst({ where: { key, ownerShopId: null } });
    if (!zone) {
      return res.status(404).json({ success: false, message: "No zone with that key." });
    }
    const existing = await prisma.shipping_zone_methods.findMany({ where: { zoneKey: key } });
    const current =
      existing.length === 0
        ? null
        : [...existing].sort((a, b) => Number(a.position ?? 0) - Number(b.position ?? 0))[0];
    const nextType = rateType ?? (current?.rateType as ShippingRateType | undefined) ?? "flat";
    const data = {
      rateType: nextType,
      rateValue: value.value,
      perItemMinor: perItem.value,
      freeAboveMinor: freeAbove.value,
    };
    const saved = current
      ? await prisma.shipping_zone_methods.update({ where: { id: current.id }, data })
      : await prisma.shipping_zone_methods.create({
          data: { zoneKey: key, name: "Standard delivery", position: 0, ...data },
        });

    await auditAdminAction(
      req,
      "settings.shipping_zone_price",
      { type: "shipping_zone", id: zone.id, label: zone.name },
      {
        rateTypeFrom: current?.rateType ?? null,
        rateTypeTo: nextType,
        rateValueFrom: current?.rateValue ?? null,
        rateValueTo: value.value,
        perItemMinorFrom: current?.perItemMinor ?? null,
        perItemMinorTo: perItem.value,
        freeAboveMinorFrom: current?.freeAboveMinor ?? null,
        freeAboveMinorTo: freeAbove.value,
      },
    );
    return res.status(200).json({
      success: true,
      key,
      rateType: saved.rateType,
      rateValue: saved.rateValue ?? null,
      perItemMinor: saved.perItemMinor ?? null,
      freeAboveMinor: saved.freeAboveMinor ?? null,
      // Clearing is not zero: the screen has to render the difference, or an admin who unset a rate
      // cannot tell it from one they set to free.
      unpriced: saved.rateValue === null || saved.rateValue === undefined,
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * Create a zone an admin named.
 *
 * The zone is appended to the end of the list, above the fallback: a new zone is a new rule, and
 * putting it first would silently take addresses away from every zone already there. Moving it is
 * its own action, so the order a table ends up in is a sequence of decisions rather than a side
 * effect of creating a row.
 */
export const createShippingZone = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const body = req.body ?? {};
    const name = String(body.name ?? "").trim();
    if (name.length < 2 || name.length > 60) {
      return res.status(400).json({
        success: false,
        message: "Give the zone a name of 2 to 60 characters - the name a buyer's delivery is priced under.",
      });
    }
    const governorates = readGovernorateIds(body.governorateIds);
    if ("refusal" in governorates) {
      return res.status(400).json({ success: false, message: governorates.refusal });
    }
    const wantsFallback = body.isFallback === true;
    const existing = await prisma.shipping_zones.findMany({
      where: { ownerShopId: null },
      select: { key: true, name: true, position: true, isFallback: true },
    });
    if (wantsFallback && existing.some((zone) => zone.isFallback === true)) {
      const current = existing.find((zone) => zone.isFallback === true);
      return res.status(409).json({
        success: false,
        message: `There is already a fallback zone (${current?.name ?? "one"}), so an address no zone covers has one answer. Clear that flag first if this is the one that should price it.`,
      });
    }
    // The key is derived from the name so a reseed cannot collide with it, and so two zones cannot
    // share one. Non-Latin names reduce to a numbered key rather than an empty one.
    const base =
      name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 40) || "zone";
    const taken = new Set(existing.map((zone) => zone.key));
    let key = base;
    for (let suffix = 2; taken.has(key); suffix += 1) key = `${base}-${suffix}`;

    // The new zone goes above the fallback, which stays the last resort in the list a person reads:
    // the fallback answers what nothing covers, so a rule that covers something belongs before it.
    const existingOrder = orderedZones(existing);
    const withoutFallback = existingOrder.filter((zone) => zone.isFallback !== true).map((zone) => zone.key);
    const fallbacks = existingOrder.filter((zone) => zone.isFallback === true).map((zone) => zone.key);
    const order = wantsFallback ? [...withoutFallback, ...fallbacks, key] : [...withoutFallback, key, ...fallbacks];
    const created = await prisma.shipping_zones.create({
      data: {
        key,
        name,
        governorateIds: governorates.value,
        // Both columns from the one list: a zone created here is a migrated row, so the count above
        // measures history rather than the rows this door writes.
        locations: locationsFromGovernorateIds(governorates.value),
        position: order.indexOf(key),
        isFallback: wantsFallback,
        defaultParcelsDays: null,
        ownerShopId: null,
      },
    });
    // A zone with no method is a zone with no rate, which is the state the audit counts - so the
    // method exists from birth and waits for a figure rather than for a second control.
    await prisma.shipping_zone_methods.create({
      data: {
        zoneKey: key,
        name: "Standard delivery",
        position: 0,
        rateType: "flat",
        rateValue: null,
        perItemMinor: null,
        freeAboveMinor: null,
      },
    });
    await renumberZones(order);
    await auditAdminAction(
      req,
      "settings.shipping_zone_created",
      { type: "shipping_zone", id: created.id, label: name },
      { key, governorateCount: governorates.value.length, isFallback: wantsFallback },
    );
    return res.status(201).json({ success: true, key, name, isFallback: wantsFallback });
  } catch (error) {
    return next(error);
  }
};

/**
 * Change a zone's name, the governorates it covers, or whether it is the fallback.
 *
 * Coverage is replaced rather than merged: a screen that shows what a zone covers and saves it is
 * sending the whole answer, and a merge would make removing a governorate impossible from that
 * screen.
 */
export const updateShippingZone = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const key = String(req.params?.key ?? "").trim();
    if (!key) return res.status(400).json({ success: false, message: "Which zone?" });
    const zone = await prisma.shipping_zones.findFirst({ where: { key, ownerShopId: null } });
    if (!zone) return res.status(404).json({ success: false, message: "No zone with that key." });

    const body = req.body ?? {};
    const data: {
      name?: string;
      governorateIds?: number[];
      locations?: ReturnType<typeof locationsFromGovernorateIds>;
      isFallback?: boolean;
    } = {};
    if (body.name !== undefined) {
      const name = String(body.name).trim();
      if (name.length < 2 || name.length > 60) {
        return res.status(400).json({
          success: false,
          message: "Give the zone a name of 2 to 60 characters.",
        });
      }
      data.name = name;
    }
    if (body.governorateIds !== undefined) {
      const governorates = readGovernorateIds(body.governorateIds);
      if ("refusal" in governorates) {
        return res.status(400).json({ success: false, message: governorates.refusal });
      }
      data.governorateIds = governorates.value;
      // Written together with the ids, because coverage is one answer: an edit that moved only the ids
      // would leave a row whose places are the previous list, and the read prefers the places.
      data.locations = locationsFromGovernorateIds(governorates.value);
    }
    if (body.isFallback !== undefined) {
      const wantsFallback = body.isFallback === true;
      if (wantsFallback) {
        const other = await prisma.shipping_zones.findFirst({
          where: { isFallback: true, ownerShopId: null, key: { not: key } },
          select: { name: true },
        });
        if (other) {
          return res.status(409).json({
            success: false,
            message: `There is already a fallback zone (${other.name}), so an address no zone covers has one answer. Clear that flag first.`,
          });
        }
      }
      data.isFallback = wantsFallback;
    }
    if (Object.keys(data).length === 0) {
      return res.status(400).json({ success: false, message: "Nothing to change." });
    }

    await prisma.shipping_zones.update({ where: { key }, data });
    await auditAdminAction(
      req,
      "settings.shipping_zone_updated",
      { type: "shipping_zone", id: zone.id, label: data.name ?? zone.name },
      {
        nameFrom: zone.name,
        nameTo: data.name ?? zone.name,
        governorateCountFrom: (zone.governorateIds ?? []).length,
        governorateCountTo: data.governorateIds
          ? data.governorateIds.length
          : (zone.governorateIds ?? []).length,
        isFallbackFrom: zone.isFallback === true,
        isFallbackTo: data.isFallback !== undefined ? data.isFallback : zone.isFallback === true,
      },
    );
    return res.status(200).json({ success: true, key });
  } catch (error) {
    return next(error);
  }
};

/** Delete a zone and the rates inside it. The audit reports what the table no longer covers. */
export const deleteShippingZone = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const key = String(req.params?.key ?? "").trim();
    if (!key) return res.status(400).json({ success: false, message: "Which zone?" });
    const zone = await prisma.shipping_zones.findFirst({ where: { key, ownerShopId: null } });
    if (!zone) return res.status(404).json({ success: false, message: "No zone with that key." });

    const removedMethods = await prisma.shipping_zone_methods.deleteMany({ where: { zoneKey: key } });
    await prisma.shipping_zones.delete({ where: { key } });
    const remaining = await prisma.shipping_zones.findMany({
      where: { ownerShopId: null },
      select: { key: true, position: true },
    });
    await renumberZones(orderedZones(remaining).map((row) => row.key));
    await auditAdminAction(
      req,
      "settings.shipping_zone_deleted",
      { type: "shipping_zone", id: zone.id, label: zone.name },
      {
        key,
        governorateCount: (zone.governorateIds ?? []).length,
        methodsDeleted: removedMethods?.count ?? 0,
        wasFallback: zone.isFallback === true,
      },
    );
    return res.status(200).json({ success: true, key, deleted: true });
  } catch (error) {
    return next(error);
  }
};

/**
 * Move a zone one place up or down the order.
 *
 * The order is the table's rule: the first zone covering an address prices it. A move renumbers the
 * whole list from the order it produced, so two zones cannot end up sharing a position and making the
 * answer depend on row order.
 */
export const moveShippingZone = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const key = String(req.params?.key ?? "").trim();
    const direction = String((req.body ?? {}).direction ?? "").trim();
    if (!key) return res.status(400).json({ success: false, message: "Which zone?" });
    if (direction !== "up" && direction !== "down") {
      return res.status(400).json({ success: false, message: 'A move is "up" or "down".' });
    }
    const zones = await prisma.shipping_zones.findMany({
      where: { ownerShopId: null },
      select: { key: true, name: true, position: true },
    });
    const ordered = orderedZones(zones).map((zone) => zone.key);
    const from = ordered.indexOf(key);
    if (from === -1) return res.status(404).json({ success: false, message: "No zone with that key." });
    const to = direction === "up" ? from - 1 : from + 1;
    if (to < 0 || to >= ordered.length) {
      return res.status(409).json({
        success: false,
        message:
          direction === "up"
            ? "That zone is already the first one tried."
            : "That zone is already the last one tried.",
      });
    }
    const moved = [...ordered];
    moved.splice(from, 1);
    moved.splice(to, 0, key);
    await renumberZones(moved);
    const zone = zones.find((row) => row.key === key);
    await auditAdminAction(
      req,
      "settings.shipping_zone_moved",
      { type: "shipping_zone", id: key, label: zone?.name ?? key },
      { direction, from, to },
    );
    return res.status(200).json({ success: true, key, order: moved });
  } catch (error) {
    return next(error);
  }
};

/**
 * Set, change or remove an admin's figure for one directed pair.
 *
 * The override exists because the carrier's table is a promise about time and ours may be stricter.
 * A reason is required: it changes what a buyer is told, and a number that does nothing with no reason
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
 * The seed sets every rate to null on purpose: a figure invented in a fixture would be charged to
 * buyers as though an administrator had chosen it. So this makes the zones exist - each with the one
 * method it prices through - and the audit list populate itself, and somebody still has to put a rate
 * on each one.
 *
 * Upserts by key rather than inserting, so running it twice is safe and a reseed cannot create a
 * second row for a zone that already exists - and it never overwrites a rate somebody set, because
 * the method path deliberately omits `rateValue` on an existing row.
 */
export const seedShippingZones = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const existing = await prisma.shipping_zones.findMany({
      where: { ownerShopId: null },
      select: { key: true },
    });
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
          locations: zone.locations,
          position: zone.position,
          isFallback: zone.isFallback,
          defaultParcelsDays: zone.defaultParcelsDays,
          ownerShopId: null,
        },
      });
      for (const method of zone.methods) {
        await prisma.shipping_zone_methods.create({
          data: {
            zoneKey: zone.key,
            name: method.name,
            position: method.position,
            rateType: method.rateType,
            rateValue: method.rateValue,
            perItemMinor: method.perItemMinor,
            freeAboveMinor: method.freeAboveMinor,
          },
        });
      }
      created.push(zone.key);
    }
    // The seed is checked against itself before it is trusted: two fallbacks would give one address
    // two answers, and a governorate in no zone would be a destination nothing can price. The seed is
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
      unpricedZoneCount: (await prisma.shipping_zone_methods.findMany({ select: { zoneKey: true, position: true, rateValue: true } }))
        .filter((method) => method.position === 0 && typeof method.rateValue !== "number").length,
    });
  } catch (error) {
    return next(error);
  }
};
