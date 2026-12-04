// Unsubscribe tokens: an expiring token, and an end date for the old
// never-expiring ones already sitting in people's inboxes.
const old = process.env.EMAIL_UNSUBSCRIBE_SECRET;
process.env.EMAIL_UNSUBSCRIBE_SECRET = "test-unsubscribe-secret";
delete process.env.UNSUBSCRIBE_LEGACY_TOKEN_UNTIL;

import crypto from "crypto";
import {
  isValidUnsubscribeToken,
  unsubscribeTokenFor,
  UNSUBSCRIBE_TOKEN_TTL_DAYS,
} from "../../packages/utils/unsubscribe-token";

const DAY = 24 * 60 * 60 * 1000;
const now = 1_800_000_000_000;

afterAll(() => {
  process.env.EMAIL_UNSUBSCRIBE_SECRET = old;
});

describe("unsubscribeTokenFor", () => {
  it("accepts a fresh token", () => {
    const token = unsubscribeTokenFor("user-1", now);
    expect(isValidUnsubscribeToken("user-1", token, now + 60_000)).toBe(true);
  });

  it("carries the issue time, so it expires", () => {
    const token = unsubscribeTokenFor("user-1", now);
    const justInside = now + UNSUBSCRIBE_TOKEN_TTL_DAYS * DAY - 1000;
    const justOutside = now + UNSUBSCRIBE_TOKEN_TTL_DAYS * DAY + 1000;

    expect(isValidUnsubscribeToken("user-1", token, justInside)).toBe(true);
    expect(isValidUnsubscribeToken("user-1", token, justOutside)).toBe(false);
  });

  it("does not work for another user", () => {
    const token = unsubscribeTokenFor("user-1", now);
    expect(isValidUnsubscribeToken("user-2", token, now)).toBe(false);
  });

  it("rejects a token whose issue time was moved forward", () => {
    const token = unsubscribeTokenFor("user-1", now);
    const [version, issuedAt, signature] = token.split(".");
    const moved = `${version}.${Number(issuedAt) + 60 * 60}.${signature}`;

    expect(isValidUnsubscribeToken("user-1", moved, now)).toBe(false);
  });

  it("rejects a token dated in the future", () => {
    const token = unsubscribeTokenFor("user-1", now + 60 * 60 * 1000);
    expect(isValidUnsubscribeToken("user-1", token, now)).toBe(false);
  });

  it("rejects rubbish", () => {
    expect(isValidUnsubscribeToken("user-1", "", now)).toBe(false);
    expect(isValidUnsubscribeToken("user-1", "v1.abc.def", now)).toBe(false);
    expect(isValidUnsubscribeToken("user-1", "v2.1800000000.deadbeef", now)).toBe(false);
  });
});

describe("legacy tokens already in inboxes", () => {
  const legacyFor = (userId: string) =>
    crypto
      .createHmac("sha256", "test-unsubscribe-secret")
      .update(`cart-emails:${userId}`)
      .digest("hex");

  it("still work before the cutover", () => {
    expect(
      isValidUnsubscribeToken("user-1", legacyFor("user-1"), Date.parse("2026-12-04T00:00:00Z")),
    ).toBe(true);
  });

  it("stop working after the cutover", () => {
    expect(
      isValidUnsubscribeToken("user-1", legacyFor("user-1"), Date.parse("2027-02-01T00:00:00Z")),
    ).toBe(false);
  });

  it("follow an explicit cutover date", () => {
    process.env.UNSUBSCRIBE_LEGACY_TOKEN_UNTIL = "2026-12-10T00:00:00Z";
    try {
      expect(
        isValidUnsubscribeToken("user-1", legacyFor("user-1"), Date.parse("2026-12-11T00:00:00Z")),
      ).toBe(false);
    } finally {
      delete process.env.UNSUBSCRIBE_LEGACY_TOKEN_UNTIL;
    }
  });
});
