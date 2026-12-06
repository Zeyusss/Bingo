// The keys a badge is cleared with.
//
// The unseen set holds one member per message, keyed by sender and time, and the
// server builds that string before the row exists. Only the other side's
// messages are ever in the set - your own send is not counted against you - so
// they are the only ones listed here.
//
// One copy, imported by both inboxes, because the two apps are separate builds
// and the format has to match the server's exactly. A key built even slightly
// differently clears nothing, and nothing says so: the badge just stays up.
export type ChatSide = "user" | "seller";

export const seenMessageKey = (
  senderType: string,
  senderId: string,
  createdAt: string,
) => `${senderType}:${senderId}:${createdAt}`;

// What this tab actually rendered. A message with no sender id or no time
// cannot be keyed - an optimistic bubble has neither until its echo lands - and
// is skipped rather than guessed at.
export const seenMessageKeys = (
  messages: any[],
  ownSenderType: ChatSide,
): string[] => {
  const keys: string[] = [];
  for (const msg of messages ?? []) {
    if (!msg || typeof msg.senderType !== "string" || msg.senderType === ownSenderType) {
      continue;
    }
    if (typeof msg.senderId !== "string" || !msg.senderId) continue;
    const createdAt =
      msg.createdAt instanceof Date ? msg.createdAt.toISOString() : msg.createdAt;
    if (typeof createdAt !== "string" || !createdAt) continue;
    const key = seenMessageKey(msg.senderType, msg.senderId, createdAt);
    if (!keys.includes(key)) keys.push(key);
  }
  return keys;
};
