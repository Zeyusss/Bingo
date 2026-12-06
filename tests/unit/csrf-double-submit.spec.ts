// Row 297: the double-submit CSRF check on the cookie-reading auth routes.
//
// What this has to prove, in the order the risk sits:
// - The check compares against a token the server recomputes from the signed
//   httpOnly refresh cookie, so a planted csrf cookie with no header is refused
//   and a header the attacker made up is refused.
// - The token is bound to the session: a refresh mints a new jti, and the token
//   derived from the old one stops matching the moment the new refresh cookie is
//   presented. That is the replay window this closes.
// - The session id is read server-side from the refresh cookie only. Nothing the
//   client puts in a header or body selects the session; the header is compared.
// - A refusal is a recoverable 403 that does not end the session (no refresh
//   cookie cleared, no 401), and it hands a valid session a fresh token so a cold
//   tab can retry once.
import crypto from "crypto";
import jwt from "jsonwebtoken";
import {
  CSRF_COOKIE_BY_ROLE,
  CSRF_HEADER,
  REFRESH_COOKIE_BY_ROLE,
} from "../../packages/libs/auth/cookie-options";
import {
  csrfTokenForRefreshToken,
  deriveCsrfToken,
  safeEqual,
} from "../../packages/libs/auth/csrf";
import {
  CSRF_FAILURE_CODE,
  issueCsrfCookie,
  requireCsrf,
} from "../../packages/middleware/csrf";
import {
  AUTH_COOKIE_NAMES,
  clearAuthCookies,
  setRefreshCookie,
} from "../../apps/auth-service/src/utils/cookies/setCookie";

const SECRET = crypto.randomBytes(32).toString("hex");
process.env.REFRESH_TOKEN_SECRET = SECRET;

const signRefresh = (
  role: "user" | "seller" | "admin",
  jti: string,
  { secret = SECRET, expiresIn = "7d" as string | number } = {},
) => jwt.sign({ id: `${role}-1`, role, jti, tv: 0 }, secret, { expiresIn });

const makeRes = () => {
  const r: any = {};
  r.cookies = {} as Record<string, string>;
  r.status = jest.fn().mockReturnValue(r);
  r.json = jest.fn().mockReturnValue(r);
  r.cookie = jest.fn((name: string, value: string) => {
    r.cookies[name] = value;
    return r;
  });
  r.clearCookie = jest.fn().mockReturnValue(r);
  return r;
};

const run = (middleware: any, cookies: Record<string, string>, headers: Record<string, string> = {}) => {
  const req: any = { method: "POST", cookies, headers };
  const res = makeRes();
  const next = jest.fn();
  middleware(req, res, next);
  return { res, next };
};

describe("requireCsrf", () => {
  const userSession = signRefresh("user", "session-a");
  const userToken = deriveCsrfToken("user", "session-a") as string;

  it("lets a request through when the header matches the session's token", () => {
    const { res, next } = run(
      requireCsrf(["user"]),
      { [REFRESH_COOKIE_BY_ROLE.user]: userSession },
      { [CSRF_HEADER]: userToken },
    );
    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();
  });

  it("refuses with a recoverable 403 when the header is missing, and does not end the session", () => {
    const { res, next } = run(requireCsrf(["user"]), {
      [REFRESH_COOKIE_BY_ROLE.user]: userSession,
    });
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json.mock.calls[0][0]).toMatchObject({ code: CSRF_FAILURE_CODE });
    // A 401 would read as "session expired" to every client and sign the user
    // out; a cleared refresh cookie would end the session server-side.
    expect(res.status).not.toHaveBeenCalledWith(401);
    expect(res.clearCookie).not.toHaveBeenCalled();
  });

  it("hands a valid session a fresh token on that 403, so a cold tab can retry once", () => {
    const { res } = run(requireCsrf(["user"]), {
      [REFRESH_COOKIE_BY_ROLE.user]: userSession,
    });
    expect(res.cookies[CSRF_COOKIE_BY_ROLE.user]).toBe(userToken);
    // Readable by script: that is what the client copies into the header.
    expect(res.cookie.mock.calls[0][2]).toMatchObject({ httpOnly: false });
  });

  it("does not hand out a token when there is no valid session to bind it to", () => {
    const { res } = run(requireCsrf(["user"]), {});
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.cookies[CSRF_COOKIE_BY_ROLE.user]).toBeUndefined();
  });

  it("refuses a planted csrf cookie with no header", () => {
    const { res, next } = run(
      requireCsrf(["user"]),
      {
        [REFRESH_COOKIE_BY_ROLE.user]: userSession,
        [CSRF_COOKIE_BY_ROLE.user]: "planted-by-an-attacker",
      },
      {},
    );
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
  });

  it("refuses a made-up header value", () => {
    const { res, next } = run(
      requireCsrf(["user"]),
      { [REFRESH_COOKIE_BY_ROLE.user]: userSession },
      { [CSRF_HEADER]: "not-a-real-token" },
    );
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
  });

  it("stops a token derived from the session before a refresh (rotation)", () => {
    // The browser refreshed: new refresh cookie, new jti. The token it copied
    // before the refresh must not work any more.
    const rotatedSession = signRefresh("user", "session-b");
    const oldToken = csrfTokenForRefreshToken("user", userSession) as string;
    const { res, next } = run(
      requireCsrf(["user"]),
      { [REFRESH_COOKIE_BY_ROLE.user]: rotatedSession },
      { [CSRF_HEADER]: oldToken },
    );
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);

    // ... and the token for the new session is accepted, so the client that
    // re-reads the cookie recovers on the retry.
    const newToken = csrfTokenForRefreshToken("user", rotatedSession) as string;
    expect(newToken).not.toBe(oldToken);
    const retry = run(
      requireCsrf(["user"]),
      { [REFRESH_COOKIE_BY_ROLE.user]: rotatedSession },
      { [CSRF_HEADER]: newToken },
    );
    expect(retry.next).toHaveBeenCalledTimes(1);
  });

  it("ignores a refresh cookie it did not sign", () => {
    // A cookie that does not verify is no session at all, so this is the 401
    // path, not a refusal with a token behind it.
    const foreign = signRefresh("user", "session-a", { secret: "some-other-secret" });
    const { res, next } = run(
      requireCsrf(["user"]),
      { [REFRESH_COOKIE_BY_ROLE.user]: foreign },
      { [CSRF_HEADER]: userToken },
    );
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.cookies[CSRF_COOKIE_BY_ROLE.user]).toBeUndefined();
  });

  it("ignores an expired refresh cookie", () => {
    const expired = signRefresh("user", "session-a", { expiresIn: -10 });
    const { res, next } = run(
      requireCsrf(["user"]),
      { [REFRESH_COOKIE_BY_ROLE.user]: expired },
      { [CSRF_HEADER]: userToken },
    );
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(401);
  });

  // The admin service mounts requireCsrf(["admin"]) on every write it has. The
  // role list is generic and the cases above already exercise it, but naming
  // admin here is what keeps the guard's behaviour pinned for the role that
  // actually mounts it, if the role handling ever grows a special case.
  const adminSession = signRefresh("admin", "session-adm");
  const adminToken = deriveCsrfToken("admin", "session-adm") as string;

  it("refuses an admin write with no token and lets the same write through with one", () => {
    const refused = run(requireCsrf(["admin"]), {
      [REFRESH_COOKIE_BY_ROLE.admin]: adminSession,
    });
    expect(refused.next).not.toHaveBeenCalled();
    expect(refused.res.status).toHaveBeenCalledWith(403);
    expect(refused.res.json.mock.calls[0][0]).toMatchObject({ code: CSRF_FAILURE_CODE });

    const accepted = run(
      requireCsrf(["admin"]),
      { [REFRESH_COOKIE_BY_ROLE.admin]: adminSession },
      { [CSRF_HEADER]: adminToken },
    );
    expect(accepted.next).toHaveBeenCalledTimes(1);
    expect(accepted.res.status).not.toHaveBeenCalled();
  });

  it("does not let one role's token pass a route scoped to another", () => {
    const sellerSession = signRefresh("seller", "session-s");
    const sellerToken = deriveCsrfToken("seller", "session-s") as string;
    const refused = run(
      requireCsrf(["user"]),
      { [REFRESH_COOKIE_BY_ROLE.seller]: sellerSession },
      { [CSRF_HEADER]: sellerToken },
    );
    expect(refused.next).not.toHaveBeenCalled();
    // No user session was presented, so this is the 401 path, not a refusal.
    expect(refused.res.status).toHaveBeenCalledWith(401);

    // The seller's own route accepts it...
    const accepted = run(
      requireCsrf(["seller"]),
      { [REFRESH_COOKIE_BY_ROLE.seller]: sellerSession },
      { [CSRF_HEADER]: sellerToken },
    );
    expect(accepted.next).toHaveBeenCalledTimes(1);
  });

  it("accepts any live session on the session-plumbing routes", () => {
    const sellerSession = signRefresh("seller", "session-s");
    const sellerToken = deriveCsrfToken("seller", "session-s") as string;
    const { next } = run(
      requireCsrf(),
      { [REFRESH_COOKIE_BY_ROLE.seller]: sellerSession },
      { [CSRF_HEADER]: sellerToken },
    );
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("ends the session instead of asking for a token when there is no session to bind to", () => {
    // A browser with a live access cookie and no refresh session cannot satisfy
    // the check and no retry will help it, so it gets the answer every client
    // already recovers from: 401, with the dead access cookie cleared.
    const { res, next } = run(requireCsrf(["user"]), {}, { [CSRF_HEADER]: userToken });
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json.mock.calls[0][0]).toMatchObject({ code: "SESSION_MISSING" });
    const cleared = res.clearCookie.mock.calls.map((c: any[]) => c[0]);
    expect(cleared).toContain("access_token");
    expect(cleared).not.toContain("seller_access_token");
  });

  it("lets the handler answer a sessionless request where the route opted in", () => {
    // Refresh and both logouts: with no session that verifies there is nothing a
    // token could protect, and the handler is where "no refresh token" clears the
    // cookies it was presented.
    const { res, next } = run(requireCsrf(undefined, { skipWhenNoSession: true }), {});
    expect(next).toHaveBeenCalledTimes(1);
    expect(res.status).not.toHaveBeenCalled();

    // A session that does not verify is the same answer, not a CSRF failure.
    const dead = run(
      requireCsrf(undefined, { skipWhenNoSession: true }),
      { [REFRESH_COOKIE_BY_ROLE.user]: signRefresh("user", "gone", { secret: "other" }) },
      { [CSRF_HEADER]: userToken },
    );
    expect(dead.next).toHaveBeenCalledTimes(1);
  });

  it("derives the token from the signed role, not the cookie it arrived in", () => {
    // A user session presented in the seller cookie: the role comes from the
    // payload, so the token is the user one and the seller route still refuses.
    const userSessionInSellerCookie = signRefresh("user", "session-a");
    const refused = run(
      requireCsrf(["seller"]),
      { [REFRESH_COOKIE_BY_ROLE.seller]: userSessionInSellerCookie },
      { [CSRF_HEADER]: userToken },
    );
    expect(refused.next).not.toHaveBeenCalled();
    expect(refused.res.status).toHaveBeenCalledWith(401);
    expect(refused.res.cookies[CSRF_COOKIE_BY_ROLE.seller]).toBeUndefined();
  });
});

describe("the csrf cookie's own options", () => {
  it("takes COOKIE_DOMAIN so a UI host can read it, and the auth cookies do not", () => {
    const previous = process.env.COOKIE_DOMAIN;
    process.env.COOKIE_DOMAIN = " .example.com ";
    try {
      const session = signRefresh("user", "session-dom");
      const res = makeRes();
      setRefreshCookie(res, "user", session);
      const csrfSet = res.cookie.mock.calls.find((c: any[]) => c[0] === CSRF_COOKIE_BY_ROLE.user);
      const refreshSet = res.cookie.mock.calls.find((c: any[]) => c[0] === REFRESH_COOKIE_BY_ROLE.user);
      expect(csrfSet[2]).toMatchObject({ domain: ".example.com", httpOnly: false });
      expect(refreshSet[2]).not.toHaveProperty("domain");
      expect(refreshSet[2]).toMatchObject({ httpOnly: true });

      // Clearing has to use the same options, or the cookie stays behind.
      const out = makeRes();
      clearAuthCookies(out);
      const csrfClear = out.clearCookie.mock.calls.find((c: any[]) => c[0] === CSRF_COOKIE_BY_ROLE.user);
      const refreshClear = out.clearCookie.mock.calls.find((c: any[]) => c[0] === REFRESH_COOKIE_BY_ROLE.user);
      expect(csrfClear[1]).toMatchObject({ domain: ".example.com" });
      expect(refreshClear[1]).not.toHaveProperty("domain");
    } finally {
      if (previous === undefined) delete process.env.COOKIE_DOMAIN;
      else process.env.COOKIE_DOMAIN = previous;
    }
  });
});

describe("issueCsrfCookie", () => {
  it("sets the token on a logged-in read so a cold tab gets one", () => {
    const session = signRefresh("user", "session-c");
    const { res, next } = run(issueCsrfCookie(["user"]), {
      [REFRESH_COOKIE_BY_ROLE.user]: session,
    });
    expect(next).toHaveBeenCalledTimes(1);
    expect(res.cookies[CSRF_COOKIE_BY_ROLE.user]).toBe(deriveCsrfToken("user", "session-c"));
  });

  it("sets nothing when there is no session", () => {
    const { res, next } = run(issueCsrfCookie(), {});
    expect(next).toHaveBeenCalledTimes(1);
    expect(res.cookie).not.toHaveBeenCalled();
  });
});

describe("the token the server issues with a refresh cookie", () => {
  it("is readable, matches the session, and every csrf cookie is cleared on logout", () => {
    const session = signRefresh("user", "session-d");
    const res = makeRes();
    setRefreshCookie(res, "user", session);
    expect(res.cookies[CSRF_COOKIE_BY_ROLE.user]).toBe(deriveCsrfToken("user", "session-d"));
    const csrfSet = res.cookie.mock.calls.find((c: any[]) => c[0] === CSRF_COOKIE_BY_ROLE.user);
    expect(csrfSet[2]).toMatchObject({ httpOnly: false });

    // Logout walks AUTH_COOKIE_NAMES; a csrf cookie missing from it is a cookie
    // logout leaves behind.
    for (const name of Object.values(CSRF_COOKIE_BY_ROLE)) {
      expect(AUTH_COOKIE_NAMES).toContain(name);
    }
    const out = makeRes();
    clearAuthCookies(out);
    const cleared = out.clearCookie.mock.calls.map((c: any[]) => c[0]);
    for (const name of Object.values(CSRF_COOKIE_BY_ROLE)) expect(cleared).toContain(name);
  });
});

describe("safeEqual", () => {
  it("matches equal values and rejects near misses and length differences", () => {
    expect(safeEqual("abc", "abc")).toBe(true);
    expect(safeEqual("abc", "abd")).toBe(false);
    expect(safeEqual("abc", "abcd")).toBe(false);
    expect(safeEqual("", "")).toBe(true);
  });
});
