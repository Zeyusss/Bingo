// Row 121: the client now names the messages it rendered, and the socket removes
// exactly those from the unseen set. That only works if the client builds the
// same member the server counted when the message was sent: a key built even
// slightly differently removes nothing, and nothing reports it - the badge just
// stays up. So the first assertion here is parity with the server's own builder
// rather than a literal string of the client's own making.

import { seenMessageKey, seenMessageKeys } from "@packages/utils/chat-seen-keys";
import { unseenMessageKey } from "@packages/libs/redis/message.redis";

jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: {
    sadd: jest.fn(),
    srem: jest.fn(),
    scard: jest.fn(),
    del: jest.fn(),
    expire: jest.fn(),
    get: jest.fn(),
  },
}));

const buyer = "user" as const;
const at = "2026-12-06T09:00:00.000Z";
const fromSeller = (id: string, createdAt = at) => ({
  id,
  senderType: "seller",
  senderId: "s1",
  content: "is this still available?",
  createdAt,
});

it("builds the member the server counted, so the clear lands", () => {
  const [key] = seenMessageKeys([fromSeller("m1")], buyer);

  expect(key).toBe(unseenMessageKey("seller", "s1", at));
  expect(key).toBe(seenMessageKey("seller", "s1", at));
});

it("lists the other side's messages only", () => {
  const keys = seenMessageKeys(
    [
      fromSeller("m1"),
      {
        id: "m2",
        senderType: "user",
        senderId: "u1",
        content: "yes",
        createdAt: "2026-12-06T09:00:05.000Z",
      },
    ],
    buyer,
  );

  expect(keys).toEqual([`seller:s1:${at}`]);
});

it("skips a bubble with no sender id or no time instead of keying a guess", () => {
  // An optimistic bubble is the common case: it has a temp id and a time but no
  // senderId until the echo lands, so it cannot be keyed and must not be.
  expect(
    seenMessageKeys(
      [{ id: "temp_1", senderType: "seller", content: "x", createdAt: at }],
      buyer,
    ),
  ).toEqual([]);
  expect(
    seenMessageKeys([{ id: "m3", senderType: "seller", senderId: "s1" }], buyer),
  ).toEqual([]);
});

it("keeps one key per message when the same message is rendered twice", () => {
  const message = fromSeller("m1");

  expect(seenMessageKeys([message, { ...message }], buyer)).toHaveLength(1);
});

it("keys a seller's inbox by the buyer's side", () => {
  const keys = seenMessageKeys(
    [
      {
        id: "m1",
        senderType: "user",
        senderId: "u1",
        content: "hello",
        createdAt: at,
      },
      {
        id: "m2",
        senderType: "seller",
        senderId: "s1",
        content: "hello back",
        createdAt: at,
      },
    ],
    "seller",
  );

  expect(keys).toEqual([`user:u1:${at}`]);
});
