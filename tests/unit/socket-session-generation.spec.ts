// The socket's session generation, which it did not check before this cut.
//
// `verifyAccessTokenWithDb` re-read the account on every socket revalidation, but it read
// the role, blocked and deleted flags and not the token version - so a socket survived a
// change that ended every HTTP session, unless something had also written the Redis
// "sessions revoked" marker. Logout and the password paths write that marker; the admin
// second-factor change and the break-glass reset script do not (the script has no Redis).
// Reading the row's own version is what every HTTP request already does, so the socket now
// cannot drift from them.
import * as jwt from "jsonwebtoken";

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { users: { findUnique: jest.fn() }, sellers: { findUnique: jest.fn() } },
}));

import prisma from "@packages/libs/prisma";
import { verifyAccessTokenWithDb } from "@packages/middleware/verify-access-token";
import { ACCESS_COOKIE_BY_ROLE } from "@packages/libs/auth/cookie-options";

const db = prisma as any;
const SECRET = "test-access-token-secret";
process.env.ACCESS_TOKEN_SECRET = SECRET;

const adminToken = (tv?: number) =>
  jwt.sign(
    { id: "admin-1", role: "admin", ...(tv === undefined ? {} : { tv }), amr: ["pwd", "totp"] },
    SECRET,
    { expiresIn: "15m" },
  );

const buyerToken = (tv?: number) =>
  jwt.sign({ id: "buyer-1", role: "user", ...(tv === undefined ? {} : { tv }) }, SECRET, {
    expiresIn: "15m",
  });

const sellerToken = (tv?: number) =>
  jwt.sign({ id: "seller-1", role: "seller", ...(tv === undefined ? {} : { tv }) }, SECRET, {
    expiresIn: "15m",
  });

const adminCookie = (tv?: number) => `${ACCESS_COOKIE_BY_ROLE.admin}=${adminToken(tv)}`;
const sellerCookie = (tv?: number) => `${ACCESS_COOKIE_BY_ROLE.seller}=${sellerToken(tv)}`;
const buyerCookie = (tv?: number) => `${ACCESS_COOKIE_BY_ROLE.user}=${buyerToken(tv)}`;

beforeEach(() => {
  jest.clearAllMocks();
  db.users.findUnique.mockImplementation(async ({ where }: any) =>
    where?.id === "admin-1"
      ? { id: "admin-1", role: "admin", isDeleted: false, isBlocked: false, tokenVersion: 3 }
      : { id: "buyer-1", role: "user", isDeleted: false, isBlocked: false, tokenVersion: 7 },
  );
  db.sellers.findUnique.mockResolvedValue({ isDeleted: false, isBlocked: false, tokenVersion: 0 });
});

it("rejects a stale token that also never proved a factor on the generation, not on the factor", async () => {
  // Both conditions hold, and the order decides which sentence the client meets. The generation
  // assert answers "is this token still live at all", so it comes first: a dead token's claims are
  // irrelevant, and telling an admin to fetch a code spends a rate-limited attempt on a session
  // that cannot use it. Swapping the two checks leaves every other case in this file green, which
  // is why this case exists - it pins the order, not the behaviour.
  const stale = jwt.sign({ id: "admin-1", role: "admin", tv: 1, amr: ["pwd"] }, SECRET, { expiresIn: "15m" });
  await expect(verifyAccessTokenWithDb(`${ACCESS_COOKIE_BY_ROLE.admin}=${stale}`)).rejects.toThrow(
    /Session has ended/,
  );
});

it("admits an admin token minted with the account's current version", async () => {
  await expect(verifyAccessTokenWithDb(adminCookie(3))).resolves.toMatchObject({
    id: "admin-1",
    role: "admin",
  });
});

it("refuses an admin token from before the version moved - a reset, a factor change or a logout", async () => {
  await expect(verifyAccessTokenWithDb(adminCookie(2))).rejects.toThrow(/Session has ended/);
});

it("refuses a buyer token from before the version moved", async () => {
  await expect(verifyAccessTokenWithDb(buyerCookie(6))).rejects.toThrow(/Session has ended/);
});

it("admits a buyer token minted with the current version", async () => {
  await expect(verifyAccessTokenWithDb(buyerCookie(7))).resolves.toMatchObject({ id: "buyer-1" });
});

// The seller half, on purpose: the gap this cut closes was found on an admin account, and a
// case that only proves an admin is refused would leave the branch that reads the seller row
// untested - which is exactly the branch a revoked seller's socket goes through.
it("refuses a seller token from before the version moved", async () => {
  // A seller whose password changed has a row at 5 and a socket still holding a token minted
  // at 4.
  db.sellers.findUnique.mockResolvedValue({ isDeleted: false, isBlocked: false, tokenVersion: 5 });
  await expect(verifyAccessTokenWithDb(sellerCookie(4))).rejects.toThrow(/Session has ended/);
});

it("admits a seller token minted with the account's current version", async () => {
  db.sellers.findUnique.mockResolvedValue({ isDeleted: false, isBlocked: false, tokenVersion: 5 });
  await expect(verifyAccessTokenWithDb(sellerCookie(5))).resolves.toMatchObject({
    id: "seller-1",
    role: "seller",
  });
});

it("treats an absent version on both sides as the same generation", async () => {
  // The shape every row and every token had before the field existed: 0 against 0, which is
  // what isAuthenticated does on the HTTP path, so a socket and a request agree.
  db.users.findUnique.mockResolvedValue({
    id: "admin-1",
    role: "admin",
    isDeleted: false,
    isBlocked: false,
  });
  await expect(verifyAccessTokenWithDb(adminCookie())).resolves.toMatchObject({ id: "admin-1" });
});

it("refuses a token with no version when the row has one", async () => {
  await expect(verifyAccessTokenWithDb(adminCookie())).rejects.toThrow(/Session has ended/);
});
