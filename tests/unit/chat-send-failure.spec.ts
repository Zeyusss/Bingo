// The buyer inbox draws a message bubble before the server has answered, and
// used to have no branch for the socket's ERROR frame at all: the frame was
// discarded and the bubble stayed on screen looking sent. These are the two
// decisions the inbox now makes when that frame arrives.

import {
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
