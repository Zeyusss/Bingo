// Row 189: the storefront login signs a user session with role "user", and the
// refresh handler then re-derived the role from the users row. For an account
// whose row says admin that turned the storefront session into an admin one:
// the new access token went into admin_access_token, which isAuthenticated reads
// first, so every later request was an admin request - chat (`req.role !== "user"`)
// and the isUser blog routes refused it, while the hasUserAccount routes kept
// working because that guard only checks the account is there.
//
// The row is still the authority on demotion; it is not the authority on
// promotion. These two cases pin both halves.

import prisma from "@packages/libs/prisma";
import {
  issueRefreshToken,
  retireRefreshToken,
  verifyRefreshToken,
} from "../../apps/auth-service/src/utils/refresh-tokens";
import { signAccessToken } from "../../apps/auth-service/src/utils/access-token";
import {
  setAccessCookie,
  setRefreshCookie,
} from "../../apps/auth-service/src/utils/cookies/setCookie";
import { refreshToken } from "../../apps/auth-service/src/controllers/auth/user-auth";

jest.mock("../../apps/auth-service/src/controllers/auth/shared", () => ({
  __esModule: true,
  logger: {
    forRequest: () => ({
      info: jest.fn(),
      debug: jest.fn(),
      error: jest.fn(),
      authSuccess: jest.fn(),
      performanceMetric: jest.fn(),
    }),
  },
}));

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    users: { findUnique: jest.fn() },
    sellers: { findUnique: jest.fn() },
  },
}));

jest.mock("../../apps/auth-service/src/utils/refresh-tokens", () => ({
  __esModule: true,
  verifyRefreshToken: jest.fn(),
  issueRefreshToken: jest.fn(),
  retireRefreshToken: jest.fn(),
  revokeRefreshTokensFromCookies: jest.fn(),
  REFRESH_COOKIE_BY_ROLE: {
    user: "refresh_token",
    seller: "seller_refresh_token",
    admin: "admin_refresh_token",
  },
}));

jest.mock("../../apps/auth-service/src/utils/access-token", () => ({
  __esModule: true,
  signAccessToken: jest.fn(),
}));

jest.mock("../../apps/auth-service/src/utils/cookies/setCookie", () => ({
  __esModule: true,
  setAccessCookie: jest.fn(),
  setRefreshCookie: jest.fn(),
  clearAuthCookies: jest.fn(),
  clearRefreshCookie: jest.fn(),
  clearRefreshCookieNamed: jest.fn(),
}));

const db = prisma as any;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const next = jest.fn();

const refreshWith = async (decoded: any, account: any) => {
  (verifyRefreshToken as jest.Mock).mockResolvedValue(decoded);
  db.users.findUnique.mockResolvedValue(account);
  (signAccessToken as jest.Mock).mockReturnValue(`access-for-${decoded.role}`);
  (issueRefreshToken as jest.Mock).mockResolvedValue("new-refresh");
  const res = makeRes();
  await refreshToken(
    { cookies: { refresh_token: "old", admin_refresh_token: "old-admin" }, body: {} } as any,
    res,
    next,
  );
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
});

it("keeps a buyer session a buyer session when the account's row says admin", async () => {
  const res = await refreshWith(
    { id: "user-1", role: "user" },
    { id: "user-1", role: "admin", tokenVersion: 0, isBlocked: false, isDeleted: false },
  );

  // The session is still the buyer session it was signed in as. The fourth argument is the
  // methods the session proved: a refresh carries them and can never add one, and this fixture
  // carries none, so it is undefined rather than a list.
  expect(signAccessToken).toHaveBeenCalledWith("user-1", "user", 0, undefined);
  expect(setAccessCookie).toHaveBeenCalledWith(res, "user", "access-for-user");
  // The promotion is what broke chat and the blog routes: the admin cookie is
  // read first, so writing it here is what made every later request an admin one.
  expect(setAccessCookie).not.toHaveBeenCalledWith(res, "admin", expect.anything());
  // The refresh cookie is written on its own branch, so it is asserted on its
  // own: a user access token next to an admin refresh token is the same bug from
  // the other end, and it would land on the next refresh.
  expect(setRefreshCookie).toHaveBeenCalledWith(res, "user", "new-refresh");
  expect(setRefreshCookie).not.toHaveBeenCalledWith(res, "admin", expect.anything());
  expect(next).not.toHaveBeenCalled();
});

it("still drops an admin session to user when the account is no longer an admin", async () => {
  const res = await refreshWith(
    { id: "user-2", role: "admin" },
    { id: "user-2", role: "user", tokenVersion: 0, isBlocked: false, isDeleted: false },
  );

  expect(signAccessToken).toHaveBeenCalledWith("user-2", "user", 0, undefined);
  expect(setAccessCookie).toHaveBeenCalledWith(res, "user", "access-for-admin");
  expect(setAccessCookie).not.toHaveBeenCalledWith(res, "admin", expect.anything());
  expect(setRefreshCookie).toHaveBeenCalledWith(res, "user", "new-refresh");
  expect(setRefreshCookie).not.toHaveBeenCalledWith(res, "admin", expect.anything());
  expect(retireRefreshToken).toHaveBeenCalled();
});

it("keeps an admin session an admin session", async () => {
  // The session has to be one that proved the second factor: a password-only admin refresh is
  // ended by this handler rather than carried forward, so this fixture is the ordinary admin
  // session rather than the defective one (tests/unit/admin-mfa-claims.spec.ts holds the refusal).
  const res = await refreshWith(
    { id: "user-3", role: "admin", amr: ["pwd", "totp"] },
    { id: "user-3", role: "admin", tokenVersion: 0, isBlocked: false, isDeleted: false },
  );

  // The other half of the rule, and the case that stops a future "fix" from
  // making effectiveRole always "user" and leaving the two cases above green.
  // The methods travel with it, unchanged: a refresh re-states the session, it does not extend it.
  expect(signAccessToken).toHaveBeenCalledWith("user-3", "admin", 0, ["pwd", "totp"]);
  expect(setAccessCookie).toHaveBeenCalledWith(res, "admin", "access-for-admin");
  expect(setRefreshCookie).toHaveBeenCalledWith(res, "admin", "new-refresh");
  expect(setAccessCookie).not.toHaveBeenCalledWith(res, "user", expect.anything());
  expect(next).not.toHaveBeenCalled();
});
