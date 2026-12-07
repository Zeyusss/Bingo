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

// Shop breakdowns live in three JSON maps and are incremented by reading the map,
// changing one key and writing the whole map back, so two events for one shop at
// the same moment write one increment over the other - silently, and worst on the
// busiest day. Same compare-and-swap as the buyer's action history: read the maps
// and updatedAt, compute the next maps, and write only if the row is still the one
// read. `totalVisitors` needs none of this - it is written as an increment.
const MAX_STATS_ATTEMPTS = 10;

const bumpKey = (stats: unknown, key: string) => {
  const source =
    stats && typeof stats === "object" && !Array.isArray(stats)
      ? (stats as Record<string, number>)
      : {};
  const next: Record<string, number> = { ...source };
  next[key] = (Number(next[key]) || 0) + 1;
  return next;
};

// Row 413 / 428. cityStats is keyed by city alone, so a city can never be traced
// back to its country ("Cairo" the city and "Cairo" elsewhere collide, and the
// reader cannot say which country a city belongs to). A visit that carries both
// is also recorded as a pair, geoStats: { [country]: { [city]: visits } }. Old rows
// have no pairs and stay unattributable; the reader says "Unknown" for them.
const bumpPair = (stats: unknown, country: string, city: string) => {
  const source =
    stats && typeof stats === "object" && !Array.isArray(stats)
      ? (stats as Record<string, Record<string, number>>)
      : {};
  const inner = source[country] && typeof source[country] === "object" ? source[country] : {};
  return {
    ...source,
    [country]: { ...inner, [city]: (Number(inner[city]) || 0) + 1 },
  };
};

const writeShopStats = async (event: any, isNewVisitor: boolean) => {
  const country = typeof event.country === "string" ? event.country : null;
  const city = typeof event.city === "string" ? event.city : null;
  const device = typeof event.device === "string" ? event.device : null;

  for (let attempt = 1; attempt <= MAX_STATS_ATTEMPTS; attempt++) {
    const existing = await prisma.shopAnalytics.findUnique({
      where: { shopId: event.shopId },
      select: {
        countryStats: true,
        cityStats: true,
        geoStats: true,
        deviceStats: true,
        updatedAt: true,
      },
    });

    const lastVisitedAt = new Date();
    const data: Record<string, any> = { lastVisitedAt };

    if (isNewVisitor) {
      data.totalVisitors = { increment: 1 };
    }
    if (country) {
      data.countryStats = bumpKey(existing?.countryStats, country);
    }
    if (city) {
      data.cityStats = bumpKey(existing?.cityStats, city);
    }
    if (country && city) {
      data.geoStats = bumpPair(existing?.geoStats, country, city);
    }
    if (device) {
      data.deviceStats = bumpKey(existing?.deviceStats, device);
    }

    if (!existing) {
      try {
        await prisma.shopAnalytics.create({
          data: {
            shopId: event.shopId,
            totalVisitors: event.action === "shop_visit" ? 1 : 0,
            lastVisitedAt,
            countryStats: country ? { [country]: 1 } : {},
            cityStats: city ? { [city]: 1 } : {},
            geoStats: country && city ? { [country]: { [city]: 1 } } : {},
            deviceStats: device ? { [device]: 1 } : {},
          },
        });
        return;
      } catch (error: any) {
        // Two events racing to open the same shop's row: the unique index on
        // shopId catches it, and the retry merges into the row that won.
        if (error?.code === "P2002") continue;
        throw error;
      }
    }

    // The guard carries each map exactly as it was read. Mongo compares a document
    // by its fields and their order, so a map rebuilt from the same keys in another
    // order does not match (measured: 0 rows) - only the value as read does. A map
    // that is absent cannot be matched by an `equals` filter at all, which is what
    // `updatedAt` is here for. The maps narrow the match; the arm the specs pin is
    // `updatedAt` - strip it and analytics-guard-arms' "keeps three cities" fails,
    // while stripping the map comparisons leaves both analytics specs green (measured,
    // 8 of 8 still passing).
    const guard: Record<string, any> = {
      shopId: event.shopId,
      updatedAt: existing.updatedAt,
    };
    if (existing.countryStats != null) {
      guard.countryStats = { equals: existing.countryStats };
    }
    if (existing.cityStats != null) {
      guard.cityStats = { equals: existing.cityStats };
    }
    if (existing.geoStats != null) {
      guard.geoStats = { equals: existing.geoStats };
    }
    if (existing.deviceStats != null) {
      guard.deviceStats = { equals: existing.deviceStats };
    }

    const { count } = await prisma.shopAnalytics.updateMany({
      where: guard,
      data,
    });

    if (count > 0) return;
  }

  throw new Error(
    `shopAnalytics for shop ${event.shopId} was not written: ` +
      `${MAX_STATS_ATTEMPTS} attempts each found the row changed by another write. ` +
      `The ${event.action} event was not counted.`,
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
