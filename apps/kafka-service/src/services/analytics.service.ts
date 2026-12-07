import prisma from "@packages/libs/prisma";

// How many times a merge is re-read and retried when another write lands on the
// row first. Each attempt re-reads, so the bound is how many competing writes one
// event tolerates: the consumer runs one event at a time inside a batch, and the
// contention is another instance or the order service writing the same buyer.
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

export const updateShopAnalytics = async (event: any) => {
  try {
    if (!event.shopId) return;

    
    const existingAnalytics = await prisma.shopAnalytics.findUnique({
      where: { shopId: event.shopId },
    });

    const updateFields: any = {
      lastVisitedAt: new Date(),
    };

    
    if (event.action === "shop_visit") {
      let isNewVisitor = false;
      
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


      if (isNewVisitor) {
        updateFields.totalVisitors = { increment: 1 };
      }
    }

   
    if (event.country || event.city) {
      const currentCountryStats = existingAnalytics?.countryStats || {};
      const currentCityStats = existingAnalytics?.cityStats || {};

      if (event.country && typeof event.country === 'string') {
        const countryKey = event.country as string;
        (currentCountryStats as Record<string, number>)[countryKey] =
          ((currentCountryStats as Record<string, number>)[countryKey] || 0) + 1;
        updateFields.countryStats = currentCountryStats;
      }

      if (event.city && typeof event.city === 'string') {
        const cityKey = event.city as string;
        (currentCityStats as Record<string, number>)[cityKey] = 
          ((currentCityStats as Record<string, number>)[cityKey] || 0) + 1;
        updateFields.cityStats = currentCityStats;
      }
    }

   
    if (event.device && typeof event.device === 'string') {
      const currentDeviceStats = existingAnalytics?.deviceStats || {};
      const deviceKey = event.device as string;
      (currentDeviceStats as Record<string, number>)[deviceKey] = 
        ((currentDeviceStats as Record<string, number>)[deviceKey] || 0) + 1;
      updateFields.deviceStats = currentDeviceStats;
    }

    await prisma.shopAnalytics.upsert({
      where: { shopId: event.shopId },
      update: updateFields,
      create: {
        shopId: event.shopId,
        totalVisitors: event.action === "shop_visit" ? 1 : 0,
        lastVisitedAt: new Date(),
        countryStats: event.country ? { [event.country]: 1 } : {},
        cityStats: event.city ? { [event.city]: 1 } : {},
        deviceStats: event.device ? { [event.device]: 1 } : {},
      },
    });
  } catch (error) {
    console.error("Error updating shop analytics:", error);
  }
};
