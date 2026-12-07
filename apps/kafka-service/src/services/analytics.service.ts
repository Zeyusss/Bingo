import prisma from "@packages/libs/prisma";
import { recordShopVisitor } from "@packages/utils/record-shop-visitor";
import {
  ANALYTICS_ORIGIN_FIELD,
  mergeUserAnalyticsAction,
} from "@packages/utils/user-analytics-actions";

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
      // Row 643: which broker record this is, so a redelivered batch does not
      // append its views again. Absent on a purchase from the order service, which
      // has no record and needs none.
      origin: event[ANALYTICS_ORIGIN_FIELD],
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
// The device map's keys are whatever label the client sent, so it needs a budget
// for the same reason the place maps do: a client that sends a new label each
// visit would grow the document without bound. 200 distinct labels is far more
// than a real shop sees and keeps the document small (row 428).
export const MAX_DEVICES = 200;
// Row 867. The cap above bounds how many device keys a shop has. Nothing bounded
// how long one is, and the key is stored as a field name, so one visit carrying a
// megabyte label wrote a megabyte field - and two hundred of those is the 16 MB
// ceiling this map was capped to stay under. The label the platform's own client
// sends is built by useDeviceTracking.ts as "<device type> - <os name> <version> -
// <browser name> <version>" (apps/user-ui/src/hooks/useDeviceTracking.ts), which is
// 85 characters at the outside; 120 covers every label that client can produce with
// room to spare, and a label past it is not one we ship. A long label is cut rather
// than filed under "Unknown", because the device card classifies a key by the words
// in it and the device type is the first word: cutting keeps "mobile" and drops the
// tail. Two long labels that agree in their first 120 characters count together,
// which is the price of the bound.
export const MAX_DEVICE_LABEL = 120;
// How many times the write may re-read the row and try again before it says the
// event was not counted. The retry used to be a hard-coded single attempt at one
// cap boundary; this is the bound the caller and the specs read (row 428).
export const MAX_INCREMENT_ATTEMPTS = 3;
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
  // Neither a dot nor a NUL can travel in a field path, and a control character
  // inside a regex is what lint refuses here, so both are dropped as literals.
  const stripped = value.replaceAll(".", "").replaceAll("\u0000", "");
  return stripped && !stripped.startsWith("$") ? stripped : "Unknown";
};

// Cut at the bound without splitting a surrogate pair: half a character is not a
// label, and Mongo would store it as a different key from the one counted here.
const boundedLabel = (value: string) => {
  if (value.length <= MAX_DEVICE_LABEL) return value;
  const cut = value.slice(0, MAX_DEVICE_LABEL);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
};

// Row 867. The label as it arrives and the label as it may be stored. The unbounded
// one is kept because a key the map already holds is incremented as it is stored:
// nothing rewrites the keys already in a document, so a key stored before this
// bound existed stays in the row at the count it had and keeps counting when its
// label arrives again, instead of splitting into a cut copy of itself.
const deviceKeys = (value: string) => ({
  raw: pathKey(value),
  bounded: pathKey(boundedLabel(value)),
});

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
  device: { raw: string; bounded: string } | null,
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

  if (device) {
    // The device map asks for room the way the other three do. It was pushed
    // unconditionally, so the fourth map was the one with no cap at all: a client
    // sending a new label each visit wrote a new key every time (row 428). The
    // spill key stays unconditioned, because it is the escape hatch that keeps a
    // visit counted once the map is full.
    // A key the map already holds is used as stored, whatever its length (row
    // 867): the bound applies to keys this event would create, so an over-long
    // label that is already in the row keeps adding to its own count.
    const key = hasKey(row?.deviceStats, device.raw)
      ? device.raw
      : capKey(row?.deviceStats, device.bounded, MAX_DEVICES);
    increments.push({ path: "deviceStats", key });
    if (key !== "Other" && !hasKey(row?.deviceStats, key)) {
      conditions.push(roomFor("deviceStats", key, MAX_DEVICES));
    }
  }

  return { increments, conditions };
};

// The write. Answers whether the row matched: a miss is the cap saying no, never a
// lost increment, because `$inc` has no read to go stale.
const incrementStats = async (
  shopId: string,
  increments: Increment[],
  conditions: Record<string, any>[],
  isNewVisitor: boolean,
  create: boolean,
  countTheVisit: boolean,
) => {
  const inc: Record<string, number> = {};
  for (const { path, key } of increments) inc[`${path}.${key}`] = 1;
  if (isNewVisitor) inc.totalVisitors = 1;

  // A JS Date would reach Mongo as a string through `$runCommandRaw` and the row
  // would then fail every Prisma read ("failed to convert to DateTime"), so the
  // dates go in as Extended JSON dates.
  const now = { $date: new Date().toISOString() };
  // The document the insert writes: the same fields Prisma's defaults would have
  // written, plus this event's keys at 1.
  const createDocument = () => {
    const doc: Record<string, any> = {
      shopId: { $oid: shopId },
      // Row 860: a buyer's product view counts the visit that creates the row.
      // Whichever event reaches the shop first creates it, and the shop visit's own
      // visitor row is the only thing that can say this person was counted before -
      // so a shop visit keeps asking it (row 941's answer, unchanged). A product
      // view that creates the row is the shop's first known visit and nothing has
      // counted it, so it seeds 1: seeding 0 is what left a shop showing no
      // visitors while its buyers browsed, and the create is the one write that had
      // the chance, because the update path only ever adds to what is there.
      totalVisitors: countTheVisit ? 1 : 0,
      lastVisitedAt: now,
      createdAt: now,
      updatedAt: now,
    };
    for (const { path, key } of increments) {
      // `geoStats` counts under a country, so its path is dotted. The document has
      // to nest, or the visit lands under a field literally named "geoStats.Egypt"
      // and the pair map reads back one visit short.
      let node = doc;
      for (const part of path.split(".")) {
        node[part] = node[part] ?? {};
        node = node[part];
      }
      node[key] = (node[key] ?? 0) + 1;
    }
    return doc;
  };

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
  // The row is created by this same command when it is missing, so there is no
  // read-then-create window and no seeding write that could put a key past a cap
  // this path enforces. The two fields Prisma's defaults would have written are
  // written here, because a raw insert runs no Prisma default.
  // totalVisitors appears in exactly one operator. `$inc` creates the field at 1
  // on the insert when this visit is a new one, and a visit that is not a new
  // visitor still seeds it at 0. Naming it in `$setOnInsert` as well was a
  // server-side refusal, not a preference: MongoDB answers code 40 "Updating the
  // path 'totalVisitors' would create a conflict at 'totalVisitors'" - and it
  // answers it with ok: 1 and a writeErrors array, so a caller reading `n` sees a
  // cap miss while every visitor total stays at zero.
  // Only the insert carries it: on the update path `upsert` is false, so a
  // `$setOnInsert` there could never apply and would only make a reader work out why
  // it is present.
  if (create) update.$setOnInsert = { createdAt: now, ...(isNewVisitor ? {} : { totalVisitors: 0 }) };

  // The create path is an insert and the update path is `upsert: false`, because
  // MongoDB refuses `$expr` in an upsert's query predicate at all - code 224, "$expr
  // is not allowed in the query predicate for an upsert" - whether or not the
  // predicate would match. The cap conditions are `$expr`, so an upsert could only
  // ever carry them by leaving them off, and an upsert without them matches a row
  // another writer created a moment earlier and increments it past its cap: eight
  // first visits racing for a 200-key device map left 208 keys, measured.
  // An insert has no predicate to refuse. It either creates the row with this
  // event's keys, or loses the race on the unique shopId with E11000 and the caller
  // re-reads and re-plans against the real row, where a plain update applies the
  // conditions. A row deleted between the read and the update matches nothing, and
  // the next pass creates it.
  const answer: any = create
    ? await prisma.$runCommandRaw({
        insert: "shopAnalytics",
        documents: [createDocument()],
      })
    : await prisma.$runCommandRaw({
        update: "shopAnalytics",
        updates: [{ q: filter, u: update, upsert: false }],
      });

  // n > 0 is not success on its own: writeErrors carries a document the write
  // refused and writeConcernError a write that was not acknowledged as applied, so
  // an update that answered { n: 1, writeErrors: [...] } used to count an event
  // that was refused (row 428).
  const refused = Array.isArray(answer?.writeErrors) && answer.writeErrors.length > 0;
  const unacknowledged = Boolean(answer?.writeConcernError);
  if (refused || unacknowledged) {
    // The answer carries the reason and the caller only ever sees a boolean, so a
    // systematic refusal - a bad field type, a document the server keeps rejecting,
    // a conflict like the code-40 one - was diagnosed from the generic terminal
    // message, which names no cause. That blindness is what let a conflict hide
    // behind a cap miss. One line per refusal, with the code and the server's own
    // wording per entry, and the command this was building.
    const entries = [
      ...(Array.isArray(answer?.writeErrors) ? answer.writeErrors : []),
      ...(answer?.writeConcernError ? [answer.writeConcernError] : []),
    ].map((entry: any) => `code ${entry?.code ?? "?"}: ${entry?.errmsg ?? entry?.errInfo ?? "no message"}`);
    const line = `shopAnalytics ${create ? "insert" : "update"} for shop ${shopId} was refused: ${entries.join("; ")}`;
    // A duplicate key on the insert is the expected race, not a fault: 32 concurrent
    // first visits on a fresh shop logged 31 of them while all 32 counted, and the
    // caller re-reads and re-plans against the row that won. Logged below error so a
    // busy new shop's normal path is not the loudest thing in the log; every other
    // refusal stays at error.
    // `writeErrors` is absent on a writeConcernError-only answer, and this block runs
    // for that too, so it is read defensively: an insert answered by a write concern
    // error threw a TypeError here before the caller could retry.
    const duplicateKeyOnly =
      create &&
      !unacknowledged &&
      Array.isArray(answer?.writeErrors) &&
      answer.writeErrors.length > 0 &&
      answer.writeErrors.every((entry: any) => entry?.code === 11000);
    if (duplicateKeyOnly) console.warn(line);
    else console.error(line);
    return false;
  }
  return Number(answer?.n ?? 0) > 0;
};

const writeShopStats = async (event: any, isNewVisitor: boolean) => {
  const rawCountry = placeKey(event.country);
  const rawCity = placeKey(event.city);
  const device = typeof event.device === "string" ? deviceKeys(event.device) : null;

  const readRow = () =>
    prisma.shopAnalytics.findUnique({
      where: { shopId: event.shopId },
      select: { countryStats: true, cityStats: true, geoStats: true, deviceStats: true },
    });

  // There is no openRow and no seeding write: the increment's own command creates
  // the row when it is missing (upsert), which removes both the read-then-create
  // window and the seed that wrote countryStats and deviceStats with no cap and no
  // merge - a shop's first event could put a key past every cap the increment path
  // enforces (row 428).
  let attempt = 0;
  while (attempt < MAX_INCREMENT_ATTEMPTS) {
    attempt += 1;
    const row = await readRow();
    const { increments, conditions } = planStats(row, rawCountry, rawCity, device);
    // A missing row is created by this write, so the first attempt carries no
    // condition it could not meet. An existing row carries its cap conditions; a
    // miss there means a concurrent write filled the map between the read and the
    // increment, and the next pass re-reads, re-plans and spills the key.
    // A missing row takes the insert path, because its conditions are `$expr`
    // predicates and MongoDB refuses those in an upsert's query predicate (code
    // 224). The insert either creates the row or loses the race with E11000, and
    // either way no write lands without its cap conditions.
    // A shop visit answers with its visitor row; any other shop-traffic event is
    // the row's first known visit, so it counts itself (row 860).
    const countTheVisit = isNewVisitor || event.action !== "shop_visit";
    if (await incrementStats(event.shopId, increments, conditions, isNewVisitor, row === null, countTheVisit))
      return;
  }

  throw new Error(
    `shopAnalytics for shop ${event.shopId} was not written after ${MAX_INCREMENT_ATTEMPTS} ` +
      `attempts: the increment did not match or was refused each time. The ${event.action} event was not counted.`,
  );
};

// Which events are shop traffic (row 860).
//
// A shop visit is, and so is a product view that names the shop: the buyer is on
// the shop's own product page, and the beacon has carried the shopId all along
// (apps/user-ui/src/shared/modules/product/product-details.page.tsx:80-98). The
// consumer used to send only shop_visit here, so a shop whose buyers never opened
// its page counted nothing - not the visitor, and not the country, city or device
// maps. The other beacon actions are not shop traffic for this counter yet: a cart
// add or a wishlist add can happen from a list page that names the shop without the
// buyer having visited it, and counting those is a decision with its own cost.
export const countsAsShopTraffic = (event: any) =>
  event?.action === "shop_visit" ||
  (event?.action === "product_view" && Boolean(event?.shopId));

export const updateShopAnalytics = async (event: any) => {
  if (!event.shopId) return;

  let isNewVisitor = false;

  // Row 860: a buyer's product view is shop traffic, so it asks the same visitor
  // question a shop visit does - one row per (shop, buyer), and the row is what
  // makes twenty product views by one buyer twenty writes and one increment.
  if (countsAsShopTraffic(event)) {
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
