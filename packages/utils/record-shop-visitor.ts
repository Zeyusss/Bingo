import prisma from "@packages/libs/prisma";

// Records that `userId` visited `shopId` and says whether this call is the one that
// made them a unique visitor. The create is the arbiter: the compound unique on
// (shopId, userId) lets exactly one of any number of concurrent first visits
// insert, and only that one gets `true`. A caller that read the row first and
// upserted after cannot be trusted with this answer - the read is stale by the time
// the write lands, and the upsert swallows the collision - so two first visits both
// counted, or a first visit that did insert was counted as a repeat (row 556).
// The loser of the race takes the P2002 and refreshes `visitedAt` on the winner's row.
export const recordShopVisitor = async (shopId: string, userId: string): Promise<boolean> => {
  try {
    await prisma.uniqueShopVisitors.create({
      data: { shopId, userId, visitedAt: new Date() },
    });
    return true;
  } catch (error: any) {
    if (error?.code !== "P2002") throw error;
    await prisma.uniqueShopVisitors.update({
      where: { shopId_userId: { shopId, userId } },
      data: { visitedAt: new Date() },
    });
    return false;
  }
};
