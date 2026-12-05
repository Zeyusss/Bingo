// A chat socket authenticates once at connect; it must not keep working after
// the token expires, the account is blocked, or the sessions are revoked.
const redis = { set: jest.fn(), get: jest.fn() };
jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: redis }));

import { isSessionAlive } from "../../apps/chatting-service/src/socket-session";
import {
  markSessionsRevoked,
  sessionsWereRevoked,
} from "../../packages/libs/auth/session-revocation";

const now = 1_700_000_000_000;
const expected = { id: "u1", role: "user" };
const verifyOk = jest.fn(async () => ({ id: "u1", role: "user", exp: now / 1000 + 600 }));
const notRevoked = jest.fn(async () => false);

beforeEach(() => jest.clearAllMocks());

it("keeps a socket whose token is live, verified and not revoked", async () => {
  await expect(
    isSessionAlive({
      now,
      tokenExpiresAt: now + 60_000,
      expected,
      verify: verifyOk,
      wasRevoked: notRevoked,
    }),
  ).resolves.toBe(true);
});

it("closes a socket whose token has expired, without asking anyone", async () => {
  await expect(
    isSessionAlive({
      now,
      tokenExpiresAt: now - 1,
      expected,
      verify: verifyOk,
      wasRevoked: notRevoked,
    }),
  ).resolves.toBe(false);
  expect(verifyOk).not.toHaveBeenCalled();
});

it("closes a socket when the account was blocked or deleted", async () => {
  const verify = jest.fn(async () => {
    throw new Error("User account is inactive or blocked");
  });
  await expect(
    isSessionAlive({ now, tokenExpiresAt: now + 60_000, expected, verify, wasRevoked: notRevoked }),
  ).resolves.toBe(false);
});

it("closes a socket when the sessions behind it were revoked", async () => {
  const wasRevoked = jest.fn(async () => true);
  await expect(
    isSessionAlive({
      now,
      tokenExpiresAt: now + 60_000,
      expected,
      verify: verifyOk,
      wasRevoked,
    }),
  ).resolves.toBe(false);
  expect(wasRevoked).toHaveBeenCalledWith("user", "u1", undefined);
});

it("closes a socket that verified as somebody else", async () => {
  const verify = jest.fn(async () => ({ id: "someone-else", role: "user", exp: now / 1000 }));
  await expect(
    isSessionAlive({ now, tokenExpiresAt: now + 60_000, expected, verify, wasRevoked: notRevoked }),
  ).resolves.toBe(false);
});

it("writes the revocation marker with a 15 minute life", async () => {
  await markSessionsRevoked("user", "u1");
  expect(redis.set).toHaveBeenCalledWith("sessions-revoked:user:u1", expect.stringMatching(/^\d{10}$/), "EX", 900);
});

it("a login after the revocation is not revoked, a token from before it is", async () => {
  redis.get.mockResolvedValue("1700000100");
  await expect(sessionsWereRevoked("user", "u1", 1700000099)).resolves.toBe(true);
  await expect(sessionsWereRevoked("user", "u1", 1700000100)).resolves.toBe(false);
  await expect(sessionsWereRevoked("user", "u1", 1700000500)).resolves.toBe(false);
  // no issue time, or an old bare flag: stay safe
  await expect(sessionsWereRevoked("user", "u1")).resolves.toBe(true);
  redis.get.mockResolvedValue("1");
  await expect(sessionsWereRevoked("user", "u1", 1700000500)).resolves.toBe(true);
  redis.get.mockResolvedValue(null);
  await expect(sessionsWereRevoked("user", "u1", 1)).resolves.toBe(false);
});

it("reads the marker, and treats a Redis failure as revoked", async () => {
  redis.get.mockResolvedValue("1");
  await expect(sessionsWereRevoked("user", "u1")).resolves.toBe(true);
  expect(redis.get).toHaveBeenCalledWith("sessions-revoked:user:u1");

  // The read is the only thing standing between an ended session and an open
  // socket, so an unreadable marker is a closed socket, not an open one. Chat is
  // the only caller: the cost of being wrong here is a reconnect, the cost of the
  // other answer is a logged-out session that keeps acting.
  redis.get.mockRejectedValue(new Error("redis down"));
  await expect(sessionsWereRevoked("user", "u1")).resolves.toBe(true);
  await expect(sessionsWereRevoked("user", "u1", 1700000500)).resolves.toBe(true);
});

it("closes a socket when the marker cannot be read", async () => {
  redis.get.mockRejectedValue(new Error("redis down"));
  await expect(
    isSessionAlive({
      now,
      tokenExpiresAt: now + 60_000,
      expected,
      verify: verifyOk,
      wasRevoked: sessionsWereRevoked,
    }),
  ).resolves.toBe(false);
});

it("retries the marker once before giving up on it", async () => {
  redis.set.mockRejectedValueOnce(new Error("redis down")).mockResolvedValueOnce("OK");
  await markSessionsRevoked("user", "u1");
  expect(redis.set).toHaveBeenCalledTimes(2);
  expect(redis.set).toHaveBeenLastCalledWith(
    "sessions-revoked:user:u1",
    expect.stringMatching(/^\d{10}$/),
    "EX",
    900,
  );
});

it("does not throw when the marker cannot be written at all", async () => {
  const error = jest.spyOn(console, "error").mockImplementation(() => {});
  redis.set.mockRejectedValue(new Error("redis down"));
  await expect(markSessionsRevoked("user", "u1")).resolves.toBeUndefined();
  expect(redis.set).toHaveBeenCalledTimes(2);
  expect(error).toHaveBeenCalled();
  error.mockRestore();
});
