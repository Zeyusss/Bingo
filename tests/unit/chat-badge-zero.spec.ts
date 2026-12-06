// Row 201, the settle condition. Zeroing the open thread's count is written from
// an effect that depends on the conversation list, so a zero that returns a new
// array re-triggers that effect - which is a loop whenever the page has nothing
// keyable to name and the marker is therefore never recorded. No test mounts
// either inbox page, so this is the only place the property can be pinned.

import { withoutUnread } from "@packages/utils/chat-badge";

const chats = [
  { conversationId: "c1", unreadCount: 3 },
  { conversationId: "c2", unreadCount: 1 },
];

it("draws the open thread as zero and leaves the others alone", () => {
  expect(withoutUnread(chats, "c1")).toEqual([
    { conversationId: "c1", unreadCount: 0 },
    { conversationId: "c2", unreadCount: 1 },
  ]);
});

it("returns the same array when the count is already zero", () => {
  const already = [{ conversationId: "c1", unreadCount: 0 }];

  // Identity, not equality: this is what stops the effect re-running itself.
  expect(withoutUnread(already, "c1")).toBe(already);
});

it("returns the same array when the thread is not in the list", () => {
  expect(withoutUnread(chats, "c9")).toBe(chats);
  expect(withoutUnread(chats, null)).toBe(chats);
});
