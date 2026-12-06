/**
 * Rows 384 and 387: a failure state published as a valid value.
 *
 * getUnseenCount returned 0 in its catch, and the send path published that 0 to
 * the receiver as "nothing unread" while the member for the message it had just
 * delivered was never added. isIdentityOnline returned false in its catch under
 * a comment that said "Unknown is not offline", so a Redis outage read as every
 * counterparty being offline.
 *
 * The fix is one value in each helper: undefined means the read did not happen,
 * and the callers leave the field out. These cases pin the helpers; the socket
 * and the inbox payloads are pinned in chat-unknown-is-not-a-value-socket.spec.ts
 * and chat-unknown-is-not-a-value-inbox.spec.ts.
 */
const redisClient = {
  sadd: jest.fn(),
  srem: jest.fn(),
  scard: jest.fn(),
  del: jest.fn(),
  get: jest.fn(),
  expire: jest.fn(),
  time: jest.fn(),
  zcount: jest.fn(),
  eval: jest.fn(),
};

jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: redisClient,
}));

import { getUnseenCount } from "@packages/libs/redis/message.redis";
import { isIdentityOnline } from "../../apps/chatting-service/src/presence-lease";

let error: jest.SpyInstance;

beforeEach(() => {
  jest.clearAllMocks();
  error = jest.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  error.mockRestore();
});

describe("the unseen count", () => {
  it("answers zero when the set is empty, because zero is a fact", async () => {
    redisClient.scard.mockResolvedValue(0);
    expect(await getUnseenCount("user", "c1")).toBe(0);
  });

  it("answers the size of the set when the read worked", async () => {
    redisClient.scard.mockResolvedValue(3);
    expect(await getUnseenCount("user", "c1")).toBe(3);
  });

  it("answers unknown, not zero, when Redis throws", async () => {
    redisClient.scard.mockRejectedValue(new Error("connection reset"));
    expect(await getUnseenCount("user", "c1")).toBeUndefined();
  });

  it("answers unknown when the read returns something that is not a number", async () => {
    redisClient.scard.mockResolvedValue(undefined);
    expect(await getUnseenCount("user", "c1")).toBeUndefined();
  });

  it("still logs the failure, once per call", async () => {
    redisClient.scard.mockRejectedValue(new Error("connection reset"));
    await getUnseenCount("user", "c1");
    expect(error).toHaveBeenCalledTimes(1);
  });
});

describe("presence", () => {
  it("answers online when an unexpired lease exists", async () => {
    redisClient.time.mockResolvedValue(["1765000000", "0"]);
    redisClient.zcount.mockResolvedValue(1);
    expect(await isIdentityOnline("user", "u1")).toBe(true);
  });

  it("answers offline when the set has no live lease, which is a fact", async () => {
    redisClient.time.mockResolvedValue(["1765000000", "0"]);
    redisClient.zcount.mockResolvedValue(0);
    expect(await isIdentityOnline("user", "u1")).toBe(false);
  });

  it("answers unknown, not offline, when the clock read fails", async () => {
    redisClient.time.mockRejectedValue(new Error("connection reset"));
    expect(await isIdentityOnline("user", "u1")).toBeUndefined();
  });

  it("answers unknown, not offline, when the set read fails", async () => {
    redisClient.time.mockResolvedValue(["1765000000", "0"]);
    redisClient.zcount.mockRejectedValue(new Error("connection reset"));
    expect(await isIdentityOnline("user", "u1")).toBeUndefined();
  });
});
