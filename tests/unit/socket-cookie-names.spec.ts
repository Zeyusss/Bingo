// Row 275: every access cookie the app sets is a cookie the socket reads.
//
// The websocket's handshake reader spelled two of the three cookie names by
// hand, so a session in the third (the admin one) authenticated as nobody: the
// socket closed 4001 and nothing was logged. The cases below walk the one map
// that defines the names, so a role added to it without being read by the
// socket fails here rather than going quiet in production.
//
// Nothing under test is stubbed: the tokens are real JWTs signed with the test
// secret, verifyAccessTokenWithDb is the real function the handshake calls, and
// the only mock is Prisma (the account rows it checks a role against).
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

// An admin token carries the methods its session proved; the socket refuses an admin
// identity without a second factor (docs/security/admin-2fa.md).
const token = (id: string, role: string) =>
  jwt.sign(role === "admin" ? { id, role, tv: 0, amr: ["pwd", "totp"] } : { id, role, tv: 0 }, SECRET);

const cookieHeader = (pairs: Record<string, string>) =>
  Object.entries(pairs)
    .map(([name, value]) => `${name}=${value}`)
    .join("; ");

beforeEach(() => {
  jest.clearAllMocks();
  // The row each role is checked against, answered by id so the admin case sees
  // an admin and the buyer case sees a user.
  db.users.findUnique.mockImplementation(async ({ where }: any) =>
    where?.id === "admin-1"
      ? { id: "admin-1", role: "admin", isDeleted: false, isBlocked: false }
      : { id: where?.id, role: "user", isDeleted: false, isBlocked: false },
  );
  db.sellers.findUnique.mockResolvedValue({ isDeleted: false, isBlocked: false });
});

describe("row 275: the socket reads every access cookie the app sets", () => {
  for (const [role, name] of Object.entries(ACCESS_COOKIE_BY_ROLE)) {
    it(`a handshake carrying only ${name} authenticates as ${role}`, async () => {
      const decoded = await verifyAccessTokenWithDb(
        cookieHeader({ [name]: token(`${role}-1`, role) }),
      );

      expect(decoded).toMatchObject({ id: `${role}-1`, role });
    });
  }

  it("a browser holding a buyer and an admin session stays the buyer's on the socket", () => {
    // Chat has no admin identity, so the admin cookie is the fallback and not
    // the primary here - unlike the guards, where admin first is deliberate.
    const decoded = verifyAccessToken(
      cookieHeader({
        [ACCESS_COOKIE_BY_ROLE.admin]: token("admin-1", "admin"),
        [ACCESS_COOKIE_BY_ROLE.user]: token("buyer-1", "user"),
      }),
    );

    expect(decoded).toMatchObject({ id: "buyer-1", role: "user" });
  });

  it("still takes the bearer token when no cookie carries one", () => {
    const decoded = verifyAccessToken(undefined, `Bearer ${token("seller-1", "seller")}`);

    expect(decoded).toMatchObject({ id: "seller-1", role: "seller" });
  });

  it("refuses a handshake with no token at all", () => {
    expect(() => verifyAccessToken(cookieHeader({}), undefined)).toThrow(
      "No access token",
    );
  });

  it("a cookie name the app does not set is not a session", () => {
    expect(() =>
      verifyAccessToken(cookieHeader({ access_token_v2: token("buyer-1", "user") })),
    ).toThrow("No access token");
  });
});
