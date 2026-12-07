import prisma from "@packages/libs/prisma";
import { recordShopVisitor } from "@packages/utils/record-shop-visitor";
import { mergeUserAnalyticsAction } from "@packages/utils/user-analytics-actions";

// The merge and the compare-and-swap that writes it live in packages/utils, so the
// consumer and the order service send the same guard: the order service appends a
// purchase to this same array (row 576), and while it used its own
// findUnique-then-update an entry could be lost with nothing retrying it. The
// comment there says what the guard protects against.
//
const extraFieldsFrom = (event: any) => {
  const extraFields: Record<string, any> = {};
  if (event.country) extraFields.country = event.country;
  if (event.city) extraFields.city = event.city;
  if (event.device) extraFields.device = event.device;
  return extraFields;
};

// A merge that cannot be written is reported, not swallowed. The caller logs it
// per event; what it must never do is leave an event looking applied.
const writeUserAnalytics = async (event: any) => {
  await mergeUserAnalyticsAction(prisma, {
    userId: event.userId,
    action: {
      action: event.action,
      productId: event.productId,
      shopId: event.shopId,
    },
    extraFields: extraFieldsFrom(event),
    createFields: (at) => ({ lastTrained: at }),
  });
};

export const updateUserAnalytics = async (event: any) => {
  await writeUserAnalytics(event);

  // update product analytics
  await updateProductAnalytics(event);
};

export const updateProductAnalytics = async (event: any) => {
  try {
    if (!event.productId) return;

    const updateFields: any = {};

    if (event.action === "product_view") updateFields.views = { increment: 1 };
    if (event.action === "add_to_cart")
      updateFields.cartAdds = { increment: 1 };
    if (event.action === "remove_from_cart")
      updateFields.cartAdds = { decrement: 1 };
    if (event.action === "add_to_wishlist")
      updateFields.wishListAdds = { increment: 1 };
    if (event.action === "remove_from_wishlist")
      updateFields.wishListAdds = { decrement: 1 };
    // `purchases` is not incremented from an event. The order service owns that
    // counter: it increments it by the quantity of each line, once, from the order
    // it just committed. A beacon event could only inflate it - the beacon knows a
    // session, not a sale.

    // Removing something never takes a counter below zero.
    if (event.action === "remove_from_cart") {
      await prisma.productAnalytics.updateMany({
        where: { productId: event.productId, cartAdds: { gt: 0 } },
        data: { cartAdds: { decrement: 1 }, lastViewedAt: new Date() },
      });
      return;
    }
    if (event.action === "remove_from_wishlist") {
      await prisma.productAnalytics.updateMany({
        where: { productId: event.productId, wishListAdds: { gt: 0 } },
        data: { wishListAdds: { decrement: 1 }, lastViewedAt: new Date() },
      });
      return;
    }

    await prisma.productAnalytics.upsert({
      where: { productId: event.productId },
      update: {
        lastViewedAt: new Date(),
        ...updateFields,
      },
      create: {
        productId: event.productId,
        shopId: event.shopId || null,
        views: event.action === "product_view" ? 1 : 0,
        cartAdds: event.action === "add_to_cart" ? 1 : 0,
        wishListAdds: event.action === "add_to_wishlist" ? 1 : 0,
        purchases: 0,
        lastViewedAt: new Date(),
      },
    });
  } catch (error) {
    // Row 137: a logged error is not a retry. The batch can only decide what a
    // failed write costs if it sees one, and it sees nothing while this returns.
    console.error("Error updating product analytics:", error);
    throw error;
  }
};

// Shop breakdowns live in four JSON maps, and every one of them is incremented by
// Mongo itself: `$inc` on the key's own field path, in one update, so two events for
// one shop at the same moment each add their own visit instead of writing one
// increment over the other. The maps used to be read, changed in memory and written
// back under a compare-and-swap. That lost nothing, but it gave up: ten attempts in
// a row that found the row changed threw the event away, and a burst is exactly when
// that happens - measured at 16 concurrent visits for one shop, 9 of 48 events were
// thrown away and never counted, and the caller parks the event (row 575). `$inc`
// does not need the loop: Mongo applies it inside the document, so there is nothing
// to lose and nothing to retry. `totalVisitors` was already written as an increment
// and stays one, in the same update.
//
// The cap still has to be exact, so the update is its own arbiter. A key that is
// already in the map is incremented unconditionally - it cannot grow the map. A key
// that is not asks the filter for room ($objectToArray on the map's size), so the
// increment only lands while the map is inside its cap; a burst that fills the map
// between the read and the write makes the filter miss, and the visit is then
// written to "Other", which is never conditioned. A visit at the cap spills; it does
// not park.
// Row 428. country and city arrive from the browser, and they become KEYS in one
// Mongo document per shop. A client that sends a new random string each time grows
// that document without bound until it hits the 16 MB ceiling, and the shop's
// analytics stop being writable. So a key must look like a place name (letters,
// marks, spaces, apostrophes, hyphens, at most 64 characters; dots are dropped
// because a dot in a field name is a path in Mongo), and the number of distinct
// keys is capped. Anything that fails either test is counted under "Unknown", or
// "Other" once the cap is full, so the visit still counts and the document stays
// bounded. The value is the place's name as the client's geolocation reports it
// (a country name, not an ISO code), so the shape check is on characters.
export const MAX_COUNTRIES = 250;
export const MAX_CITIES_TOTAL = 2000;
// The pair map needs one budget of its own rather than a per-country cap: what the
// document pays for is the product of countries and cities, so 250 countries times
// 500 cities each is 125,000 keys even though neither number looks large. One
// total, counting distinct (country, city) pairs.
export const MAX_PAIRS_TOTAL = 2000;
// The client's geolocation reports these when its lookup fails, and a pair built
// from them says nothing: the visit still counts, but it is not filed under a
// country named "Unknown" with a city named "Location Not Available".
const UNRESOLVED_PLACES = new Set(["Unknown", "Location Not Available"]);
const PLACE_NAME = /^[\p{L}\p{M}][\p{L}\p{M} '-]{0,63}$/u;

export const placeKey = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const trimmed = value.replace(/\./g, "").replace(/\s+/g, " ").trim();
  return PLACE_NAME.test(trimmed) ? trimmed : "Unknown";
};

// hasOwnProperty, not `in`: `in` walks the prototype chain, so a key named
// "constructor" or "toString" would answer yes to a map that does not contain it
// and slip past the cap as a brand new key.
const capKey = (stats: unknown, key: string, max: number) => {
  const source = stats && typeof stats === "object" && !Array.isArray(stats) ? (stats as object) : {};
  return Object.prototype.hasOwnProperty.call(source, key) || Object.keys(source).length < max
    ? key
    : "Other";
};

const countPairs = (geo: unknown) => {
  if (!geo || typeof geo !== "object" || Array.isArray(geo)) return 0;
  let pairs = 0;
  for (const cities of Object.values(geo as Record<string, unknown>)) {
    if (cities && typeof cities === "object" && !Array.isArray(cities)) {
      pairs += Object.keys(cities as object).length;
    }
  }
  return pairs;
};

const hasPair = (geo: unknown, country: string, city: string) => {
  if (!geo || typeof geo !== "object" || Array.isArray(geo)) return false;
  const inner = (geo as Record<string, unknown>)[country];
  return Boolean(
    inner && typeof inner === "object" && Object.prototype.hasOwnProperty.call(inner, city),
  );
};

const pathKey = (value: string) => {
  // A map key becomes part of a Mongo field path below, so a key carrying a dot
  // would address a nested field and a key starting with "$" would be read as an
  // operator. Place keys already drop dots; a device label is whatever the client
  // sent, so it is made path-safe here, the same way (dropped, not encoded).
  const stripped = value.replace(/\./g, "").replace(/\u0000/g, "");
  return stripped && !stripped.startsWith("$") ? stripped : "Unknown";
};

const hasKey = (stats: unknown, key: string) =>
  Boolean(
    stats &&
      typeof stats === "object" &&
      !Array.isArray(stats) &&
      Object.prototype.hasOwnProperty.call(stats, key),
  );

const mapSize = (path: string) => ({
  $size: { $objectToArray: { $ifNull: [`$${path}`, {}] } },
});

// The pair map is bounded by one total rather than per country, so its condition
// counts every city of every country: the product of the two numbers is what the
// document pays for.
const pairCount = () => ({
  $sum: {
    $map: {
      input: { $objectToArray: { $ifNull: ["$geoStats", {}] } },
      as: "country",
      in: { $size: { $objectToArray: { $ifNull: ["$$country.v", {}] } } },
    },
  },
});

// "the map has room, or the key is already there". The second arm is what keeps a
// visit counting for a key the map already holds when a burst filled the map in
// between: the cap bounds the number of keys, never the count in one of them.
const roomFor = (path: string, key: string, max: number) => ({
  $or: [{ $expr: { $lt: [mapSize(path), max] } }, { [`${path}.${key}`]: { $exists: true } }],
});

const roomForPair = (country: string, city: string) => ({
  $or: [
    { $expr: { $lt: [pairCount(), MAX_PAIRS_TOTAL] } },
    { [`geoStats.${country}.${city}`]: { $exists: true } },
  ],
});

type Increment = { path: string; key: string };

// Which keys this event increments, and which of them the cap has to be asked
// about. The key itself is still chosen here, from the row as read, so the read
// decides where a visit is filed and the filter decides whether it may be; the
// spill key ("Other") is never conditioned, because it is the escape hatch that
// keeps a visit counted once the map is full.
const planStats = (
  row: { countryStats?: unknown; cityStats?: unknown; geoStats?: unknown; deviceStats?: unknown } | null,
  rawCountry: string | null,
  rawCity: string | null,
  device: string | null,
) => {
  const increments: Increment[] = [];
  const conditions: Record<string, any>[] = [];

  const country = rawCountry ? capKey(row?.countryStats, rawCountry, MAX_COUNTRIES) : null;
  if (country) {
    increments.push({ path: "countryStats", key: country });
    if (country !== "Other" && !hasKey(row?.countryStats, country)) {
      conditions.push(roomFor("countryStats", country, MAX_COUNTRIES));
    }
  }

  const city = rawCity ? capKey(row?.cityStats, rawCity, MAX_CITIES_TOTAL) : null;
  if (city) {
    increments.push({ path: "cityStats", key: city });
    if (city !== "Other" && !hasKey(row?.cityStats, city)) {
      conditions.push(roomFor("cityStats", city, MAX_CITIES_TOTAL));
    }
  }

  if (country && city && !UNRESOLVED_PLACES.has(country) && !UNRESOLVED_PLACES.has(city)) {
    const pair = hasPair(row?.geoStats, country, city);
    // A pair is written under the same country key the flat maps use, and only
    // while the pair map has room for it. When it has not, the pair is declined
    // rather than renamed: renaming it "Other" would file the same visit twice,
    // once as a pair and again as the city's unattributed remainder, and the
    // locations list would then total more than the country card above it.
    if (pair || countPairs(row?.geoStats) < MAX_PAIRS_TOTAL) {
      increments.push({ path: `geoStats.${country}`, key: city });
      if (!pair) conditions.push(roomForPair(country, city));
    }
  }

  if (device) increments.push({ path: "deviceStats", key: device });

  return { increments, conditions };
};

// The write. Answers whether the row matched: a miss is the cap saying no, never a
// lost increment, because `$inc` has no read to go stale.
const incrementStats = async (
  shopId: string,
  increments: Increment[],
  conditions: Record<string, any>[],
  isNewVisitor: boolean,
) => {
  const inc: Record<string, number> = {};
  for (const { path, key } of increments) inc[`${path}.${key}`] = 1;
  if (isNewVisitor) inc.totalVisitors = 1;

  // A JS Date would reach Mongo as a string through `$runCommandRaw` and the row
  // would then fail every Prisma read ("failed to convert to DateTime"), so the
  // dates go in as Extended JSON dates.
  const now = { $date: new Date().toISOString() };
  const update: Record<string, any> = { $set: { lastVisitedAt: now, updatedAt: now } };
  // An event with no place and no device still says when the shop was last seen.
  if (Object.keys(inc).length > 0) update.$inc = inc;

  // shopId is an ObjectId in the document (`String @db.ObjectId`), so the filter
  // has to say so: a bare string does not match it, and the update would look like
  // a cap miss and send every visit down the spill path.
  const filter: Record<string, any> = { shopId: { $oid: shopId } };
  if (conditions.length > 0) filter.$and = conditions;

  // Prisma's query builder cannot increment one key of a Json map (row 428), and
  // the maps are Json columns, so the increment goes to Mongo directly. `updatedAt`
  // is set by hand because `@updatedAt` is Prisma's, not Mongo's.
  const answer: any = await prisma.$runCommandRaw({
    update: "shopAnalytics",
    updates: [{ q: filter, u: update }],
  });

  return Number(answer?.n ?? 0) > 0;
};

const writeShopStats = async (event: any, isNewVisitor: boolean) => {
  const rawCountry = placeKey(event.country);
  const rawCity = placeKey(event.city);
  const device = typeof event.device === "string" ? pathKey(event.device) : null;

  const readRow = () =>
    prisma.shopAnalytics.findUnique({
      where: { shopId: event.shopId },
      select: { countryStats: true, cityStats: true, geoStats: true, deviceStats: true },
    });

  // The row as the seller service opens it: no maps at all (analytics.ts creates
  // one with `shopId`, `totalVisitors` and `lastVisitedAt`). Every map below is
  // created by the increment that needs it, so a row with no maps needs no arm of
  // its own.
  const openRow = () =>
    prisma.shopAnalytics.create({
      data: {
        shopId: event.shopId,
        totalVisitors: event.action === "shop_visit" ? 1 : 0,
        lastVisitedAt: new Date(),
        countryStats: rawCountry ? { [rawCountry]: 1 } : {},
        cityStats: rawCity ? { [rawCity]: 1 } : {},
        geoStats:
          rawCountry && rawCity && !UNRESOLVED_PLACES.has(rawCountry) && !UNRESOLVED_PLACES.has(rawCity)
            ? { [rawCountry]: { [rawCity]: 1 } }
            : {},
        deviceStats: device ? { [device]: 1 } : {},
      },
    });

  let existing = await readRow();

  if (!existing) {
    try {
      await openRow();
      return;
    } catch (error: any) {
      // Two events racing to open the same shop's row: the unique index on
      // shopId catches it, and the loser merges into the row that won.
      if (error?.code !== "P2002") throw error;
      existing = await readRow();
    }
  }

  if (existing) {
    const { increments, conditions } = planStats(existing, rawCountry, rawCity, device);
    if (await incrementStats(event.shopId, increments, conditions, isNewVisitor)) return;

    // The filter said no, so a concurrent write filled the map between the read
    // and this increment. Read it again: the cap now sees the fuller map and the
    // key it would have used becomes "Other", which the retry writes
    // unconditioned. One retry, and only at a cap boundary.
    const after = await readRow();
    if (!after) {
      await openRow();
      return;
    }
    const spilled = planStats(after, rawCountry, rawCity, device);
    if (await incrementStats(event.shopId, spilled.increments, [], isNewVisitor)) return;
  }

  throw new Error(
    `shopAnalytics for shop ${event.shopId} was not written: the row could not be ` +
      `created and the increment did not match it. The ${event.action} event was not counted.`,
  );
};

export const updateShopAnalytics = async (event: any) => {
  if (!event.shopId) return;

  let isNewVisitor = false;

  if (event.action === "shop_visit") {
    if (event.userId) {
      try {
        isNewVisitor = await recordShopVisitor(event.shopId, event.userId);
      } catch (error) {
        // Row 137: this used to log and carry on, so a visitor whose row could not
        // be written was never recorded - and since the row is the increment's own
        // guard, that buyer was counted again on their next visit. It throws now:
        // the event is retried, the row lands, and the guard makes the second
        // attempt's increment a no-op. The retry is safe because `isNewVisitor` is
        // decided again by the create, not remembered.
        console.log("Error tracking unique visitor:", error);
        throw error;
      }
    }
  }

  await writeShopStats(event, isNewVisitor);
};
