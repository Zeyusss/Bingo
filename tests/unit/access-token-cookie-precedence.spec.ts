// Row 302: the handshake took the first *present* cookie, not the first one
// that verifies.
//
// `SOCKET_COOKIE_ORDER.map((name) => cookies[name]).find(Boolean)` picks the
// first cookie that exists and hands it to `jwt.verify`. If that one has
// expired, the whole handshake throws and the live session behind it never gets
// its turn. Access cookies are session cookies with no maxAge, so the stale one
// is still in the browser: an admin who logged into the buyer site earlier
// carries an expired buyer token first, and the admin fallback - which exists
// precisely so the admin app's log viewer can connect - only ran when the other
// two cookies were absent rather than stale.
//
// Nothing under test is stubbed: real JWTs signed with the test secret, the real
// middleware, and Prisma the only mock.
import * as jwt from "jsonwebtoken";

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    users: { findUnique: jest.fn() },
    sellers: { findUnique: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import { ACCESS_COOKIE_BY_ROLE } from "@packages/libs/auth/cookie-options";
import {
  verifyAccessToken,
  verifyAccessTokenWithDb,
} from "@packages/middleware/verify-access-token";

const db = prisma as any;
const SECRET = "test-access-token-secret";
process.env.ACCESS_TOKEN_SECRET = SECRET;

// An admin token carries the methods its session proved (docs/security/admin-2fa.md): the
// socket refuses an admin token with no second factor, so a case about the admin fallback
// has to send the shape an admin session actually has.
const live = (id: string, role: string) =>
  jwt.sign(role === "admin" ? { id, role, amr: ["pwd", "totp"] } : { id, role }, SECRET);
// Signed by the same secret and already past its expiry, which is what a
// session cookie from a site the reader logged out of - or never logged out of -
// looks like in the browser.
const stale = (id: string, role: string) =>
  jwt.sign({ id, role, exp: Math.floor(Date.now() / 1000) - 60 }, SECRET);

const cookieHeader = (pairs: Record<string, string>) =>
  Object.entries(pairs)
    .map(([name, value]) => `${name}=${value}`)
    .join("; ");

beforeEach(() => {
  jest.clearAllMocks();
  db.users.findUnique.mockImplementation(async ({ where }: any) =>
    where?.id === "admin-1"
      ? { id: "admin-1", role: "admin", isDeleted: false, isBlocked: false }
      : { id: where?.id, role: "user", isDeleted: false, isBlocked: false },
  );
  db.sellers.findUnique.mockResolvedValue({ isDeleted: false, isBlocked: false });
});

describe("row 302: the socket tries every cookie it was sent, not just the first", () => {
  it("the probe: a stale buyer cookie in front of a live seller cookie connects as the seller", async () => {
    const decoded = await verifyAccessTokenWithDb(
      cookieHeader({
        [ACCESS_COOKIE_BY_ROLE.user]: stale("buyer-1", "user"),
        [ACCESS_COOKIE_BY_ROLE.seller]: live("seller-1", "seller"),
      }),
    );

    expect(decoded).toMatchObject({ id: "seller-1", role: "seller" });
  });

  it("an admin whose buyer cookie went stale still reaches the socket as admin", async () => {
    // The harm in the row: the admin fallback is what lets the admin app's own
    // log viewer connect at all, and it was unreachable for an admin who had
    // ever logged into the buyer site.
    const decoded = await verifyAccessTokenWithDb(
      cookieHeader({
        [ACCESS_COOKIE_BY_ROLE.user]: stale("buyer-1", "user"),
        [ACCESS_COOKIE_BY_ROLE.admin]: live("admin-1", "admin"),
      }),
    );

    expect(decoded).toMatchObject({ id: "admin-1", role: "admin" });
  });

  it("a cookie signed with another secret falls through to a live one behind it", () => {
    const foreign = jwt.sign({ id: "buyer-1", role: "user" }, "not-the-secret");

    const decoded = verifyAccessToken(
      cookieHeader({
        [ACCESS_COOKIE_BY_ROLE.user]: foreign,
        [ACCESS_COOKIE_BY_ROLE.seller]: live("seller-1", "seller"),
      }),
    );

    expect(decoded).toMatchObject({ id: "seller-1", role: "seller" });
  });

  it("a signed token with no role falls through to a complete one behind it", () => {
    const incomplete = jwt.sign({ id: "buyer-1" }, SECRET);

    const decoded = verifyAccessToken(
      cookieHeader({
        [ACCESS_COOKIE_BY_ROLE.user]: incomplete,
        [ACCESS_COOKIE_BY_ROLE.seller]: live("seller-1", "seller"),
      }),
    );

    expect(decoded).toMatchObject({ id: "seller-1", role: "seller" });
  });

  it("refuses when every candidate has expired, with the expiry it would have thrown before", () => {
    // Trying them all must not turn into accepting a dead session: nothing
    // verifies, so the handshake still fails, and it fails the way a single
    // expired cookie failed - the caller sees the expiry, not a generic refusal.
    expect(() =>
      verifyAccessToken(
        cookieHeader({
          [ACCESS_COOKIE_BY_ROLE.user]: stale("buyer-1", "user"),
          [ACCESS_COOKIE_BY_ROLE.seller]: stale("seller-1", "seller"),
          [ACCESS_COOKIE_BY_ROLE.admin]: stale("admin-1", "admin"),
        }),
      ),
    ).toThrow(/jwt expired/);
  });

  it("keeps the order: a live buyer cookie still wins over a live seller cookie", () => {
    // The fix changes which cookie is *tried*, not which one wins when more
    // than one is valid. Master's deployed order is the socket's identity.
    const decoded = verifyAccessToken(
      cookieHeader({
        [ACCESS_COOKIE_BY_ROLE.seller]: live("seller-1", "seller"),
        [ACCESS_COOKIE_BY_ROLE.user]: live("buyer-1", "user"),
      }),
    );

    expect(decoded).toMatchObject({ id: "buyer-1", role: "user" });
  });

  it("still takes the bearer token when no cookie carries one", () => {
    const decoded = verifyAccessToken(undefined, `Bearer ${live("seller-1", "seller")}`);

    expect(decoded).toMatchObject({ id: "seller-1", role: "seller" });
  });

  it("does not fall back to the bearer header for a browser whose cookies all failed", () => {
    // A header is a fallback for clients that send no cookies, not a second
    // identity for a browser whose session is dead. Master refused here and so
    // does this; the change is inside the cookie list, not around it.
    expect(() =>
      verifyAccessToken(
        cookieHeader({ [ACCESS_COOKIE_BY_ROLE.user]: stale("buyer-1", "user") }),
        `Bearer ${live("seller-1", "seller")}`,
      ),
    ).toThrow(/jwt expired/);
  });
});
