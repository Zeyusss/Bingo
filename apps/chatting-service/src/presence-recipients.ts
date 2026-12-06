import prisma from "@packages/libs/prisma";

// Who may be told that a person's presence changed: the people that person has a
// conversation with, and nobody else.
//
// Both presence handlers used to send the frame to every connected socket (the
// close handler had no filter at all), so any logged-in account holding a socket
// learned when any other account on the platform came online or went offline,
// with the raw user id in the payload - and each change cost one frame per
// connected socket, so churn cost O(sockets) sends and O(sockets^2) frames.
//
// The counterpart list comes from the participant rows the close handler already
// writes lastSeenAt through: this person's rows give the conversations, and the
// other rows in those conversations give the recipients. Both queries use an
// index that exists on the model (@@index([userId]), @@index([sellerId]),
// @@index([conversationId])), and the fan-out is now proportional to the
// conversation rather than to the whole platform. That is why there is no cache
// here: it would save two indexed reads per presence change and buy a staleness
// window on who may be told.
export const presenceRecipientKeys = async (person: {
  id: string;
  isSeller: boolean;
}): Promise<string[]> => {
  const ownKey = person.isSeller ? `seller_${person.id}` : `user_${person.id}`;

  const mine = await prisma.participant.findMany({
    where: person.isSeller ? { sellerId: person.id } : { userId: person.id },
    select: { conversationId: true },
  });

  const conversationIds = [...new Set(mine.map((row) => row.conversationId))];
  if (conversationIds.length === 0) return [];

  const members = await prisma.participant.findMany({
    where: { conversationId: { in: conversationIds } },
    select: { userId: true, sellerId: true },
  });

  const keys = new Set<string>();
  for (const member of members) {
    // A participant row carries one side or the other, and the same account id
    // can be a buyer and a seller, so both keys are collected.
    if (member.userId) keys.add(`user_${member.userId}`);
    if (member.sellerId) keys.add(`seller_${member.sellerId}`);
  }
  keys.delete(ownKey);
  return [...keys];
};
