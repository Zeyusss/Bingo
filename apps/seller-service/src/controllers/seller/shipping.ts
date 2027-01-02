// The shop's own delivery table, and the switch between it and the platform's.
//
// Every shop prices delivery one of two ways. `shippingMode: "platform"` is the default and means the
// table the dashboard edits prices this shop's parcels - the same prices for every shop, which is what
// makes delivery comparable across the marketplace. `"own"` means the shop keeps its own zones in the
// same collections, marked with its id in `ownerShopId`, and checkout charges those where they cover
// the address.
//
// What "own" does NOT mean is that the shop can leave part of the country unpriced. Checkout keeps the
// platform's price as the fallback for every address the shop's own table does not cover, so a seller
// can compete on delivery without ever handing a buyer a destination nobody can price. That is why
// this file lets a shop switch to "own" with no rows at all: the platform's prices still apply, and the
// screen says so.
//
// A shop's rows are namespaced by key (`shop-<shop id>-<slug>`) because the key is unique across the
// collection, and every query here filters `ownerShopId` to this shop's id - a seller can only ever
// read or write their own table.
import { NextFunction, Response } from "express";
import prisma from "@packages/libs/prisma";
import { AuthError, NotFoundError, ValidationError } from "@packages/error-handler";
import { SHIPPING_GOVERNORATES } from "@packages/utils/shipping-promise";
import { zoneLocations, type ShippingPlace } from "@packages/utils/shipping-places";
import {
  SHIPPING_PERCENT_REFUSAL,
  isShippingRateType,
  orderedZones,
  type ShippingRateType,
} from "@packages/utils/shipping-zones";

type ShopRow = { id: string; name: string; shippingMode: string | null };

/** The shop this request belongs to, or a refusal - every route here is scoped by it. */
const shopFor = async (req: any): Promise<ShopRow> => {
  const sellerId = req?.seller?.id;
  if (!sellerId) throw new AuthError("Only a shop can change its delivery rates.");
  const shop = await prisma.shops.findUnique({
    where: { sellerId },
    select: { id: true, name: true, shippingMode: true },
  });
  if (!shop) throw new NotFoundError("Shop not found for this seller.");
  return shop as ShopRow;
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

/**
 * The places a zone covers, from the governorates the seller ticked.
 *
 * The screen offers the carrier's 27 governorates for this cut, so the request names ids and the row
 * is written as places - one shape on disk, whatever the screen can say today. `locationsFromIds` is
 * the only conversion, so a screen that later offers a country, a continent or a postcode writes the
 * same field the picker already writes.
 */
const locationsFromIds = (ids: number[]): ShippingPlace[] =>
  ids.map((id) => ({ kind: "governorate" as const, code: String(id) }));

/** The governorate ids the seller named, deduped and checked against the carrier's own list. */
const readGovernorateIds = (raw: unknown): { value: number[] } | { refusal: string } => {
  if (raw === undefined) return { value: [] };
  if (!Array.isArray(raw)) {
    return { refusal: "The governorates a zone covers arrive as a list of the carrier's ids." };
  }
  const known = new Set(SHIPPING_GOVERNORATES.map((governorate) => governorate.id));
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
 * The governorates a request names, whichever of the two shapes it uses.
 *
 * The screen sends `governorateIds`. The response carries `locations` too, so a client that reads a
 * zone and writes it back sends places - accepted when every one of them is a governorate, and
 * refused with a sentence naming what this screen can do when it is not. The wider vocabulary is on
 * disk and is not a seller feature in this cut: refusing is what stops a country or a postcode being
 * dropped on the floor as an empty list, which would read as "covers nothing".
 */
const readRequestedCoverage = (body: any): { value: number[] } | { refusal: string } => {
  if (body?.locations === undefined) return readGovernorateIds(body?.governorateIds);
  if (!Array.isArray(body.locations)) {
    return { refusal: "The places a zone covers arrive as a list." };
  }
  const ids: number[] = [];
  for (const place of body.locations) {
    const kind = String(place?.kind ?? "").trim();
    if (kind !== "governorate") {
      return {
        refusal:
          "This screen sets a zone's coverage by governorate, so a zone covering a country, a continent or a postcode cannot be saved here yet.",
      };
    }
    const code = String(place?.code ?? "").trim();
    if (!/^\d+$/.test(code)) {
      return { refusal: `"${code}" is not a governorate id.` };
    }
    const id = Number(code);
    if (!ids.includes(id)) ids.push(id);
  }
  return readGovernorateIds(ids);
};

/** The key a shop's zone is stored under. The key is unique across the collection, so it is prefixed. */
const keyFor = (shopId: string, name: string, taken: Set<string>): string => {
  const slug =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32) || "zone";
  const base = `shop-${shopId}-${slug}`;
  let key = base;
  for (let suffix = 2; taken.has(key); suffix += 1) key = `${base}-${suffix}`;
  return key;
};

/** Renumber this shop's zones 0..n-1 in the order they should be tried. */
const renumber = async (keysInOrder: string[]) => {
  for (let index = 0; index < keysInOrder.length; index += 1) {
    await prisma.shipping_zones.update({
      where: { key: keysInOrder[index] },
      data: { position: index },
    });
  }
};

/**
 * A delivery table in the order checkout tries it, each zone with the rate its first method charges.
 *
 * `null` is the platform's own table (`ownerShopId: null`) and a shop id is that shop's. Both are read
 * the same way on purpose: the seller screen shows the platform's prices to a shop that is on them, and
 * a second reader for the same rows is how the two would come to disagree about what a shop is charged.
 */
const zonesOf = async (ownerShopId: string | null) => {
  const zones = await prisma.shipping_zones.findMany({
    where: { ownerShopId },
    select: {
      key: true,
      name: true,
      governorateIds: true,
      locations: true,
      position: true,
      isFallback: true,
      defaultParcelsDays: true,
    },
  });
  const methods = await prisma.shipping_zone_methods.findMany({
    where: { zoneKey: { in: zones.map((zone) => zone.key) } },
    select: {
      zoneKey: true,
      name: true,
      position: true,
      rateType: true,
      rateValue: true,
      perItemMinor: true,
      freeAboveMinor: true,
    },
  });
  return orderedZones(zones).map((zone) => {
    const own = methods
      .filter((method) => method.zoneKey === zone.key)
      .sort((a, b) => Number(a.position ?? 0) - Number(b.position ?? 0));
    const first = own[0] ?? null;
    // Both shapes go out: `locations` is what the row holds, and `governorateIds` is read back out of
    // it for the screen's governorate picker, which is the whole of what this cut offers.
    const locations = zoneLocations(zone);
    const governorateIds = locations
      .filter((place) => place.kind === "governorate")
      .map((place) => Number(place.code))
      .filter((id) => Number.isInteger(id));
    return {
      key: zone.key,
      name: zone.name,
      governorateIds,
      locations,
      position: zone.position ?? 0,
      isFallback: zone.isFallback === true,
      priced: !!first && typeof first.rateValue === "number",
      rate: first
        ? {
            name: first.name,
            rateType: first.rateType,
            rateValue: first.rateValue ?? null,
            perItemMinor: first.perItemMinor ?? null,
            freeAboveMinor: first.freeAboveMinor ?? null,
          }
        : null,
    };
  });
};

/**
 * What the shop's delivery looks like, and which table prices it.
 *
 * The governorate list travels with it so the screen can offer coverage without shipping the
 * carrier's 729-pair table to a browser.
 */
export const getShopShipping = async (req: any, res: Response, next: NextFunction) => {
  try {
    const shop = await shopFor(req);
    const zones = await zonesOf(shop.id);
    return res.status(200).json({
      success: true,
      mode: shop.shippingMode === "own" ? "own" : "platform",
      zones,
      governorates: SHIPPING_GOVERNORATES.map((governorate) => ({
        id: governorate.id,
        name: governorate.en,
        nameAr: governorate.ar,
      })),
      // What the screen needs to say when a shop is on its own table with nothing priced yet: the
      // platform's prices still apply, so nothing is broken and nothing is hidden.
      pricedZoneCount: zones.filter((zone) => zone.priced).length,
      // Bingo's own table, read-only: a seller deciding whether to price delivery themselves should be
      // able to see what they are charged today, which is what the platform's prices are for them.
      platformZones: await zonesOf(null),
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * Switch between the platform's delivery table and the shop's own.
 *
 * Switching to "own" keeps the rows the shop already has and starts nothing: with no row covering an
 * address, checkout charges the platform's price for it. Switching back to "platform" keeps the rows
 * too - they are the shop's own work, and a seller who changes their mind twice should find their
 * zones still there - but nothing reads them until the mode changes again.
 */
export const updateShopShippingMode = async (req: any, res: Response, next: NextFunction) => {
  try {
    const shop = await shopFor(req);
    const mode = String(req.body?.mode ?? "").trim();
    if (mode !== "platform" && mode !== "own") {
      throw new ValidationError('Delivery is priced by "platform" or by "own" rates.');
    }
    await prisma.shops.update({ where: { id: shop.id }, data: { shippingMode: mode } });
    return res.status(200).json({ success: true, mode });
  } catch (error) {
    return next(error);
  }
};

/** Add a zone to the shop's own table. */
export const createShopShippingZone = async (req: any, res: Response, next: NextFunction) => {
  try {
    const shop = await shopFor(req);
    const name = String(req.body?.name ?? "").trim();
    if (name.length < 2 || name.length > 60) {
      throw new ValidationError("Give the zone a name of 2 to 60 characters.");
    }
    const governorates = readRequestedCoverage(req.body);
    if ("refusal" in governorates) throw new ValidationError(governorates.refusal);
    const wantsFallback = req.body?.isFallback === true;
    // A zone covering nothing can never price an order, so a seller who saved one would have set a
    // rate on a row that never charges it and been told nothing. The fallback is the exception and
    // the only one: covering nothing is exactly what it is for.
    if (governorates.value.length === 0 && !wantsFallback) {
      throw new ValidationError(
        "A zone that covers no governorate would never price anything. Tick the governorates it covers, or make it the fallback zone, which prices what the others do not.",
      );
    }

    const existing = await prisma.shipping_zones.findMany({
      where: { ownerShopId: shop.id },
      select: { key: true, position: true, isFallback: true },
    });
    if (wantsFallback && existing.some((zone) => zone.isFallback === true)) {
      throw new ValidationError(
        "You already have a fallback zone, so an address your zones do not cover has one answer. Clear that flag first.",
      );
    }
    const order = orderedZones(existing);
    const withoutFallback = order.filter((zone) => zone.isFallback !== true).map((zone) => zone.key);
    const fallbacks = order.filter((zone) => zone.isFallback === true).map((zone) => zone.key);
    const key = keyFor(shop.id, name, new Set(existing.map((zone) => zone.key)));
    const placement = wantsFallback
      ? [...withoutFallback, ...fallbacks, key]
      : [...withoutFallback, key, ...fallbacks];

    await prisma.shipping_zones.create({
      data: {
        key,
        name,
        // Written as places and left with no carrier ids: a row the shop owns prices from `locations`,
        // and `governorateIds` is the platform's migration source, not a second place to keep in step.
        governorateIds: [],
        locations: locationsFromIds(governorates.value),
        position: placement.indexOf(key),
        isFallback: wantsFallback,
        defaultParcelsDays: null,
        ownerShopId: shop.id,
      },
    });
    // A zone with no method is a zone with no rate, which is the state the screen counts - so the
    // method exists from birth and waits for a figure.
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
    await renumber(placement);
    return res.status(201).json({ success: true, key, name, isFallback: wantsFallback });
  } catch (error) {
    return next(error);
  }
};

/** Change a zone's name, the governorates it covers, or whether it is the shop's fallback. */
export const updateShopShippingZone = async (req: any, res: Response, next: NextFunction) => {
  try {
    const shop = await shopFor(req);
    const key = String(req.params?.key ?? "").trim();
    const zone = await prisma.shipping_zones.findFirst({
      where: { key, ownerShopId: shop.id },
    });
    if (!zone) throw new NotFoundError("No zone of yours with that key.");

    const data: {
      name?: string;
      governorateIds?: number[];
      locations?: ShippingPlace[];
      isFallback?: boolean;
    } = {};
    if (req.body?.name !== undefined) {
      const name = String(req.body.name).trim();
      if (name.length < 2 || name.length > 60) {
        throw new ValidationError("Give the zone a name of 2 to 60 characters.");
      }
      data.name = name;
    }
    if (req.body?.governorateIds !== undefined || req.body?.locations !== undefined) {
      const governorates = readRequestedCoverage(req.body);
      if ("refusal" in governorates) throw new ValidationError(governorates.refusal);
      data.governorateIds = [];
      data.locations = locationsFromIds(governorates.value);
    }
    if (req.body?.isFallback !== undefined) {
      const wantsFallback = req.body.isFallback === true;
      if (wantsFallback) {
        const other = await prisma.shipping_zones.findFirst({
          where: { isFallback: true, ownerShopId: shop.id, key: { not: key } },
          select: { name: true },
        });
        if (other) {
          throw new ValidationError(
            `You already have a fallback zone (${other.name}). Clear that flag first.`,
          );
        }
      }
      data.isFallback = wantsFallback;
    }
    if (Object.keys(data).length === 0) throw new ValidationError("Nothing to change.");
    // The same rule as the create, checked against what the row would look like after the edit: a
    // zone that ends up covering nothing and is not the fallback would never price anything. That
    // covers clearing the places, clearing the fallback flag, or both at once - the seller is told
    // before the row is written rather than after a checkout quietly ignores it.
    const nextFallback = data.isFallback ?? zone.isFallback === true;
    const nextPlaces = data.locations ? data.locations.length : zoneLocations(zone).length;
    if (!nextFallback && nextPlaces === 0) {
      throw new ValidationError(
        "A zone that covers no governorate would never price anything. Tick the governorates it covers, or make it the fallback zone, which prices what the others do not.",
      );
    }

    await prisma.shipping_zones.update({ where: { key }, data });
    return res.status(200).json({ success: true, key });
  } catch (error) {
    return next(error);
  }
};

/** Delete one of the shop's zones and the rates inside it. */
export const deleteShopShippingZone = async (req: any, res: Response, next: NextFunction) => {
  try {
    const shop = await shopFor(req);
    const key = String(req.params?.key ?? "").trim();
    const zone = await prisma.shipping_zones.findFirst({ where: { key, ownerShopId: shop.id } });
    if (!zone) throw new NotFoundError("No zone of yours with that key.");

    // Both writes in one transaction. Two separate deletes leave a window in which the methods are
    // gone and the zone is not - and a zone re-created under the same name derives the same key, so
    // the new zone would be born beside an orphan method at the same position, with two rows for the
    // rate reader to choose from.
    //
    // The callback form rather than the array form, because the array form hides the writes from
    // `scripts/count-guard-check.js`: the statements inside it are not statements the scanner can
    // read, so a guarded delete would read as an unguarded one. Routing through the callback keeps
    // both writes visible as `tx.…` statements to the tools that police them, which is worth more
    // than the shorter call.
    const ratesRemoved = await prisma.$transaction(async (tx) => {
      // The count is read rather than dropped. A zone with no methods is legal - a row written before
      // methods existed - so zero is not a failure here, but a delete that never asks how many rows it
      // removed cannot tell that from a write that did nothing, and the caller is told either way.
      const removed = await tx.shipping_zone_methods.deleteMany({ where: { zoneKey: key } });
      await tx.shipping_zones.delete({ where: { key } });
      return removed.count;
    });
    const remaining = await prisma.shipping_zones.findMany({
      where: { ownerShopId: shop.id },
      select: { key: true, position: true },
    });
    await renumber(orderedZones(remaining).map((row) => row.key));
    return res.status(200).json({ success: true, key, deleted: true, ratesRemoved });
  } catch (error) {
    return next(error);
  }
};

/** Move a zone one place up or down the order the shop's zones are tried in. */
export const moveShopShippingZone = async (req: any, res: Response, next: NextFunction) => {
  try {
    const shop = await shopFor(req);
    const key = String(req.params?.key ?? "").trim();
    const direction = String(req.body?.direction ?? "").trim();
    if (direction !== "up" && direction !== "down") {
      throw new ValidationError('A move is "up" or "down".');
    }
    const zones = await prisma.shipping_zones.findMany({
      where: { ownerShopId: shop.id },
      select: { key: true, position: true },
    });
    const ordered = orderedZones(zones).map((zone) => zone.key);
    const from = ordered.indexOf(key);
    if (from === -1) throw new NotFoundError("No zone of yours with that key.");
    const to = direction === "up" ? from - 1 : from + 1;
    if (to < 0 || to >= ordered.length) {
      throw new ValidationError(
        direction === "up"
          ? "That zone is already the first one tried."
          : "That zone is already the last one tried.",
      );
    }
    const moved = [...ordered];
    moved.splice(from, 1);
    moved.splice(to, 0, key);
    await renumber(moved);
    return res.status(200).json({ success: true, key, order: moved });
  } catch (error) {
    return next(error);
  }
};

/**
 * Set what one of the shop's zones charges.
 *
 * The rate is written onto the zone's first method, creating that method when the zone has none: a
 * zone's price hangs off a method, and the screen edits the one checkout charges. `rateValue: 0` is a
 * decision to ship free and is accepted; `null` unsets it and is accepted too, because taking a rate
 * away has to be possible - it puts the zone back into the count the screen shows.
 */
export const updateShopShippingZoneRate = async (req: any, res: Response, next: NextFunction) => {
  try {
    const shop = await shopFor(req);
    const key = String(req.params?.key ?? "").trim();
    const zone = await prisma.shipping_zones.findFirst({ where: { key, ownerShopId: shop.id } });
    if (!zone) throw new NotFoundError("No zone of yours with that key.");

    const body = req.body ?? {};
    const rateTypeRaw = body.rateType;
    const rateType: ShippingRateType | null =
      rateTypeRaw === undefined || rateTypeRaw === null || rateTypeRaw === ""
        ? null
        : isShippingRateType(rateTypeRaw)
          ? rateTypeRaw
          : null;
    if (rateTypeRaw !== undefined && rateTypeRaw !== null && rateTypeRaw !== "" && !rateType) {
      throw new ValidationError('A rate is either "flat", a number of piastres, or "percent".');
    }
    const value = readMinor(body.rateValue);
    if ("refusal" in value) throw new ValidationError(value.refusal);
    const perItem = readMinor(body.perItemMinor);
    if ("refusal" in perItem) throw new ValidationError(`Per item: ${perItem.refusal}`);
    const freeAbove = readMinor(body.freeAboveMinor);
    if ("refusal" in freeAbove) throw new ValidationError(`Free above: ${freeAbove.refusal}`);

    const methods = await prisma.shipping_zone_methods.findMany({ where: { zoneKey: key } });
    const current =
      methods.length === 0
        ? null
        : [...methods].sort((a, b) => Number(a.position ?? 0) - Number(b.position ?? 0))[0];
    const nextType = rateType ?? (current?.rateType as ShippingRateType | undefined) ?? "flat";
    // The same refusal the admin's own screen gets, in the same words: a shipping price is a figure,
    // and a share of the order is the one shape that charges more to ship something light and
    // expensive. An existing percent row keeps pricing; this is what its owner meets at the next edit.
    if (nextType === "percent") throw new ValidationError(SHIPPING_PERCENT_REFUSAL);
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
    return res.status(200).json({
      success: true,
      key,
      rateType: saved.rateType,
      rateValue: saved.rateValue ?? null,
      perItemMinor: saved.perItemMinor ?? null,
      freeAboveMinor: saved.freeAboveMinor ?? null,
      unpriced: saved.rateValue === null || saved.rateValue === undefined,
    });
  } catch (error) {
    return next(error);
  }
};
