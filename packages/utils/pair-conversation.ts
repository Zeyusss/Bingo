// The buyer and the seller's one conversation.
//
// A conversation is per pair, not per order: conversationGroup has no order
// field and participantIds is the only thing that says who is in it. Two places
// need to find or make it - the route a buyer uses to start chatting, and the
// server-written line a seller's answer to a help request leaves behind (row
// 484) - so the rule for "which conversation" lives here instead of in two
// copies that can disagree about it.
//
// The pair can end up with two groups when two requests pass the find at the
// same time. Keep the older one and remove the loser, so a pair has one chat.

export const pairConversationWhere = (userId: string, sellerId: string) => ({
  isGroup: false,
  participantIds: { hasEvery: [userId, sellerId] },
});

const older = (a: any, b: any): boolean =>
  a.createdAt < b.createdAt ||
  (a.createdAt.getTime() === b.createdAt.getTime() && a.id < b.id);

export async function findOrCreatePairConversation(
  client: any,
  input: { userId: string; sellerId: string },
): Promise<{ conversation: any; isNew: boolean }> {
  const existing = await client.conversationGroup.findFirst({
    where: pairConversationWhere(input.userId, input.sellerId),
  });
  if (existing) return { conversation: existing, isNew: false };

  const created = await client.conversationGroup.create({
    data: {
      // No isGroup: the schema default is already false, and writing the
      // constant made the field look like a feature that gets set (row 318).
      creatorId: input.userId,
      participantIds: [input.userId, input.sellerId],
    },
  });

  await client.participant.createMany({
    data: [
      { conversationId: created.id, userId: input.userId },
      { conversationId: created.id, sellerId: input.sellerId },
    ],
  });

  const twin = await client.conversationGroup.findFirst({
    where: { ...pairConversationWhere(input.userId, input.sellerId), id: { not: created.id } },
    orderBy: { createdAt: "asc" },
  });
  if (twin && older(twin, created)) {
    await client.participant.deleteMany({ where: { conversationId: created.id } });
    await client.conversationGroup.delete({ where: { id: created.id } });
    return { conversation: twin, isNew: false };
  }

  return { conversation: created, isNew: true };
}
