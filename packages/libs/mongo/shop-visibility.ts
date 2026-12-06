// Which shops the public may see: live, seller verified, seller not blocked or
// deleted.
//
// This is done as three scalar queries (sellers, then their shops, then the
// products that belong to them) rather than as a nested relation filter on
// `products.Shop`. A relation filter inside a count is the kind of thing that
// only fails against a real database, and the flows suite caught exactly that:
// the homepage category counts went to 500 while the unit tests passed.
//
// It lives in packages/ rather than in the product service because the
// recommendation service serves the same catalogue to the same buyers (row 372)
// and has to apply the same rule. One implementation, imported by both, so a
// change to what "visible" means cannot reach one surface and not the other.

import prisma from "@packages/libs/prisma";
import { liveVerifiedSellerIs, notDeletedOptional } from "@packages/libs/mongo/unset";

// The seller arms are the shared definition in unset.ts - verified, not
// blocked, not deleted - so this filter and the four reads that used to spell
// `isDeleted: false` cannot drift apart again. An earlier version also asked
// `isSet: false`, which Prisma refuses on sellers.isDeleted because that column
// is not optional, so every endpoint using this filter answered 500 against a
// real database while the unit tests, which mock Prisma, passed.

export const visibleShopIds = async (): Promise<string[]> => {
  const sellers = await prisma.sellers.findMany({
    where: {
      ...liveVerifiedSellerIs,
    },
    select: { id: true },
  });
  if (sellers.length === 0) return [];

  const shops = await prisma.shops.findMany({
    where: {
      sellerId: { in: sellers.map((seller) => seller.id) },
      // shops.isDeleted is optional, so a shop written without it is absent.
      ...notDeletedOptional,
    },
    select: { id: true },
  });

  return shops.map((shop) => shop.id);
};

// The filter to put on a products query. An empty list matches nothing, which is
// the honest answer when no shop is public.
export const visibleProductShopFilter = async () => ({
  shopId: { in: await visibleShopIds() },
});
