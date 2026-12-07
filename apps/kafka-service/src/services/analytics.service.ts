import prisma from "@packages/libs/prisma";

// How many times a merge is re-read and retried when another write lands on the
// row first. Each attempt re-reads, so the bound is how many competing writes one
// event tolerates: the consumer runs one event at a time inside a batch, so the
// contention is another instance of this consumer handling the same buyer.
//
// It is not protection against a writer that does not check. The order service
// appends the purchase action with its own findUnique-then-update
// (`order-service/src/controllers/order/shared.ts:753-780`), which never sends this
// guard: if it reads, this write lands, and it writes after, this entry is gone and
// nothing retries it - this call already reported success. Row 576. The reverse is
// protected by the guard: an attempt that read before the purchase landed writes 0
// rows, retries, and merges into the re-read array.
const MAX_MERGE_ATTEMPTS = 10;

// The merge itself, with no I/O: what the `actions` array looks like once this
// event is in it. It never mutates the array it is handed - the caller keeps
// using that array as the value it compares against.
const mergeAction = (stored: any[], event: any): any[] => {
  const updatedActions = [...stored];
  const actionExisits = updatedActions.some(
    (entry: any) =>
      entry.productId === event.productId && entry.action === event.action
  );

  // store 'product_view' for recommendations
  if (event.action === "product_view") {
    updatedActions.push({
      productId: event?.productId,
      shopId: event.shopId,
      action: "product_view",
      timestamp: new Date(),
    });
  } else if (
    // No "purchase" here. The order service writes the purchase action itself
    // when an order completes, and this consumer is fed by the storefront
    // beacon, which no longer accepts a purchase: an event claiming one would
    // either be forged or count the same sale twice.
    ["add_to_cart", "add_to_wishlist"].includes(event.action) &&
    !actionExisits
  ) {
    updatedActions.push({
      productId: event?.productId,
      shopId: event.shopId,
      action: event?.action,
      timestamp: new Date(),
    });
  }
  // remove "add to cart" when "remove from cart" is triggered
  else if (event.action === "remove_from_cart") {
    return updatedActions.filter(
      (entry: any) =>
        !(
          entry.productId === event.productId &&
          entry.action === "add_to_cart"
        )
    );
  }

  // remove "add to wishlist" when "remove from wishlist" is triggered
  else if (event.action === "remove_from_wishlist") {
    return updatedActions.filter(
      (entry: any) =>
        !(
          entry.productId === event.productId &&
          entry.action === "add_to_wishlist"
        )
    );
  }

  // keep only  the last 100 actions (prevent storage overload)
  if (updatedActions.length > 100) {
    updatedActions.splice(0, updatedActions.length - 100);
  }

  return updatedActions;
};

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
  const extraFields = extraFieldsFrom(event);

  for (let attempt = 1; attempt <= MAX_MERGE_ATTEMPTS; attempt++) {
    const existing = await prisma.userAnalytics.findUnique({
      where: { userId: event.userId },
      select: { actions: true, updatedAt: true },
    });

    const stored = Array.isArray(existing?.actions)
      ? (existing.actions as any[])
      : [];
    const nextActions = mergeAction(stored, event);
    const lastVisited = new Date();

    if (!existing) {
      try {
        await prisma.userAnalytics.create({
          data: {
            userId: event?.userId,
            lastVisited,
            lastTrained: lastVisited,
            actions: nextActions,
            ...extraFields,
          },
        });
        return;
      } catch (error: any) {
        // Another event for the same buyer created the row between the read and
        // this write. The unique index on userId is what catches it; the retry
        // merges into the row that won instead of replacing it.
        if (error?.code === "P2002") continue;
        throw error;
      }
    }

    // Compare-and-swap. The write only lands if the row is still the one this
    // attempt read: `actions` is the value being merged, so a writer that changed
    // it makes the filter miss, and this attempt's copy is thrown away instead of
    // overwriting theirs. `updatedAt` is carried for the row whose `actions` is
    // absent (null), which a Json `equals` filter cannot match here.
    const guard: Record<string, any> = {
      userId: event.userId,
      updatedAt: existing.updatedAt,
    };
    if (Array.isArray(existing.actions)) {
      guard.actions = { equals: existing.actions };
    }

    const { count } = await prisma.userAnalytics.updateMany({
      where: guard,
      data: {
        lastVisited,
        actions: nextActions,
        ...extraFields,
      },
    });

    if (count > 0) return;
  }

  throw new Error(
    `userAnalytics for user ${event.userId} was not written: ` +
      `${MAX_MERGE_ATTEMPTS} attempts each found the row changed by another write. ` +
      `The ${event.action} event for product ${event.productId} was not recorded.`,
  );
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
    console.error("Error updating product analytics:", error);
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
    // `updatedAt` is here for.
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
        const existingVisitor = await prisma.uniqueShopVisitors.findUnique({
          where: {
            shopId_userId: {
              shopId: event.shopId,
              userId: event.userId,
            },
          },
        });

        isNewVisitor = !existingVisitor;

        await prisma.uniqueShopVisitors.upsert({
          where: {
            shopId_userId: {
              shopId: event.shopId,
              userId: event.userId,
            },
          },
          update: {
            visitedAt: new Date(),
          },
          create: {
            shopId: event.shopId,
            userId: event.userId,
            visitedAt: new Date(),
          },
        });
      } catch (error) {
        console.log("Error tracking unique visitor:", error);
      }
    }
  }

  await writeShopStats(event, isNewVisitor);
};
