// Drawing a thread's badge as zero.
//
// The inboxes zero the open conversation's count when they mark it read, and
// that write sits inside an effect that lists the conversation list among its
// dependencies. Returning a fresh array when the count was already zero
// re-triggered the effect that made the call, forever, on every pass where the
// page had nothing keyable to name - a thread the buyer wrote and the seller has
// not answered, an empty thread, a socket that is not OPEN.
//
// So the only thing this function promises is that it hands back the same array
// when there is nothing to change. Callers can write it unconditionally and the
// render loop settles.
export const withoutUnread = (chats: any[], conversationId: string | null | undefined) => {
  if (!conversationId) return chats;
  const target = (chats ?? []).find((chat) => chat?.conversationId === conversationId);
  if (!target || target.unreadCount === 0) return chats;
  return chats.map((chat) =>
    chat?.conversationId === conversationId ? { ...chat, unreadCount: 0 } : chat,
  );
};
