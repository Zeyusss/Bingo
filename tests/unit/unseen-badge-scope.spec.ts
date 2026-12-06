// Row 121: opening a thread and scrolling back cleared the whole unseen set, so
// the badge for the newest message - which the buyer never reached - went with
// it. The clear is bounded now: it removes the members the client says it
// rendered, and a caller that sends no keys leaves the set alone rather than
// guessing "everything".

import redis from "@packages/libs/redis";
import {
  clearSeenMessages,
  incrementUnseenCount,
} from "@packages/libs/redis/message.redis";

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

const client = redis as any;

beforeEach(() => {
  jest.clearAllMocks();
});

it("clears only the messages the client rendered, leaving the rest unseen", async () => {
  await clearSeenMessages("user", "conv-1", [
    "seller:s1:2026-12-06T09:00:00.000Z",
    "seller:s1:2026-12-06T09:01:00.000Z",
  ]);

  // One member removed per rendered message, on the same set the increment
  // writes to - not a delete of the set.
  expect(client.srem).toHaveBeenCalledWith(
    "unseen_msgs:user_conv-1",
    "seller:s1:2026-12-06T09:00:00.000Z",
    "seller:s1:2026-12-06T09:01:00.000Z",
  );
  expect(client.del).not.toHaveBeenCalled();
});

it("leaves the set untouched when the caller sends no keys", async () => {
  await clearSeenMessages("user", "conv-1", []);

  // The failure this replaces: a keyless clear wiped the conversation, so a
  // buyer who never saw the newest message lost its badge.
  expect(client.srem).not.toHaveBeenCalled();
  expect(client.del).not.toHaveBeenCalled();
});

it("writes and clears the same set for the same receiver and conversation", async () => {
  await incrementUnseenCount("seller", "conv-2", "user:u1:2026-12-06T09:00:00.000Z");
  await clearSeenMessages("seller", "conv-2", ["user:u1:2026-12-06T09:00:00.000Z"]);

  expect(client.sadd.mock.calls[0][0]).toBe("unseen_msgs:seller_conv-2");
  expect(client.srem.mock.calls[0][0]).toBe("unseen_msgs:seller_conv-2");
});

it("expires the retired counter key, so it cannot sit in Redis forever", async () => {
  await incrementUnseenCount("user", "conv-3", "seller:s1:2026-12-06T09:00:00.000Z");

  // Nothing writes `unseen:*` any more and it never had a TTL of its own. The
  // expiry is set from the write path of the same conversation, so a key left
  // behind by the old code ages out with the set rather than living forever.
  expect(client.expire).toHaveBeenCalledWith("unseen_msgs:user_conv-3", 30 * 24 * 60 * 60);
  expect(client.expire).toHaveBeenCalledWith("unseen:user_conv-3", 30 * 24 * 60 * 60);
});
