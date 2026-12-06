// The buyer inbox draws a message bubble before the server has answered, and
// used to have no branch for the socket's ERROR frame at all: the frame was
// discarded and the bubble stayed on screen looking sent. These are the two
// decisions the inbox now makes when that frame arrives.

import {
  applyEcho,
  lastSettledContent,
  readSendFailure,
  splitOptimistic,
} from "../../apps/user-ui/src/shared/components/chats/chat-frames";

const stored = { id: "m1", content: "an older message", senderType: "user" };
const inFlight = { id: "temp-1", content: "too long", senderType: "user", isOptimistic: true };
const alsoInFlight = { id: "temp-2", content: "second", senderType: "user", isOptimistic: true };

it("reads the reason, the thread and the bubble out of the frame", () => {
  expect(
    readSendFailure({
      type: "ERROR",
      payload: {
        code: "message_too_long",
        message: "A message can be at most 2000 characters.",
        conversationId: "c1",
        clientMessageId: "temp-1",
      },
    }),
  ).toEqual({
    code: "message_too_long",
    message: "A message can be at most 2000 characters.",
    conversationId: "c1",
    clientMessageId: "temp-1",
  });
});

it("still shows something for a frame that carries only a message", () => {
  expect(readSendFailure({ type: "ERROR", message: "Rate limit exceeded. Slow down." })).toMatchObject({
    code: "unknown",
    message: "Rate limit exceeded. Slow down.",
  });
  expect(readSendFailure({ type: "ERROR" }).message).toMatch(/not sent/);
});

it("takes the bubble that failed off the screen and leaves the rest alone", () => {
  const { kept, failed } = splitOptimistic([stored, inFlight, alsoInFlight], "temp-1");

  expect(kept).toEqual([stored, alsoInFlight]);
  // The text comes back, so a rejected message is not lost with its bubble.
  expect(failed).toEqual([inFlight]);
  expect(failed[0].content).toBe("too long");
});

it("without a bubble id, every unsettled bubble in the thread comes off", () => {
  const { kept, failed } = splitOptimistic([stored, inFlight, alsoInFlight]);

  expect(kept).toEqual([stored]);
  expect(failed).toHaveLength(2);
});

it("keeps a message the server confirmed even when nothing is in flight", () => {
  expect(splitOptimistic([stored], "temp-1")).toEqual({ kept: [stored], failed: [] });
  expect(splitOptimistic([], "temp-1")).toEqual({ kept: [], failed: [] });
});

it("puts the last stored line back in the conversation list when a send fails", () => {
  // The sidebar drew "too long" the moment it was typed. Refetching the list
  // does not help - the server's list is unchanged, so react-query hands back
  // the same object and the state holding that line never updates.
  expect(lastSettledContent([stored, inFlight, alsoInFlight])).toBe("an older message");
  expect(lastSettledContent([stored, { id: "m2", content: "hello", senderType: "user" }, inFlight])).toBe(
    "hello",
  );
  // Nothing was ever stored in this thread: the line goes away, it does not
  // fall back to the failed text.
  expect(lastSettledContent([inFlight])).toBe("");
  expect(lastSettledContent([])).toBe("");
});

it("settles the bubble and keeps one entry per stored id", () => {
  const echo = {
    id: "m2",
    content: "hello",
    senderType: "user",
    createdAt: "2026-12-06T00:00:00.000Z",
    clientMessageId: "temp-9",
  };
  const optimisticHello = { id: "temp-9", content: "hello", senderType: "user", isOptimistic: true };
  const alreadyRefetched = { id: "m2", content: "hello", senderType: "user" };

  const next = applyEcho([stored, optimisticHello, alreadyRefetched], echo, true);

  expect(next.map((msg) => msg.id)).toEqual(["m1", "m2"]);
  expect(next[1]).toMatchObject({ seen: false, createdAt: "2026-12-06T00:00:00.000Z" });
});

it("leaves a second bubble in flight alone when the first echo lands", () => {
  const next = applyEcho([stored, inFlight, alsoInFlight], { id: "m2", content: "too long", senderType: "user", clientMessageId: "temp-1" }, true);

  expect(next.map((msg) => msg.id)).toEqual(["m1", "temp-2", "m2"]);
});

it("appends a message from the other side without touching the thread", () => {
  const next = applyEcho([stored], { id: "m3", content: "from the seller", senderType: "seller" }, false);

  expect(next.map((msg) => msg.id)).toEqual(["m1", "m3"]);
  expect(next[1].senderType).toBe("seller");
});
