import * as jwt from "jsonwebtoken";
import { NextFunction, Response } from "express";
import prisma from "../libs/prisma";
import { ACCESS_TOKEN_COOKIE_NAMES } from "../libs/auth/cookie-options";
import { closedAccountMayReadOrders } from "./closed-account-order-reads";

type Role = "user" | "admin" | "seller";

// `amr` is the authentication methods the session was minted with (admin second factor,
// see packages/libs/auth/admin-mfa.ts). It is recorded per account beside the token
// version so the role guard can refuse an admin session that proved a password only;
// the guard never decides it, it only reads what the signed token says.
type TokenPayload = { id: string; role: Role; tv?: number; amr?: string[] };

// A signature-valid token and the version it was issued with.
type Candidate = TokenPayload & { tv: number };

// The fields this middleware reads off an account. The row itself is richer.
type AccountLike = {
  id?: string;
  role?: string;
  tokenVersion?: number | null;
  isBlocked?: boolean;
  isDeleted?: boolean;
  deletedAt?: Date | string | null;
};

// What the old code answered a single token with, as a value instead of a
// response, so a dead identity can be skipped instead of ending the request.
type Rejection = { status: number; body: Record<string, unknown> };

// A refusal the client can act on: it knows to refresh or send the user back to
// the sign-in screen. Any other reason is a dead end for it, so when several
// candidates were refused this one is the answer.
const isSessionStale = (rejection: Rejection) =>
  rejection.body.code === "SESSION_STALE";

// Row 129: which roles the browser still holds an expired access token for.
//
// A role guard refuses with 403 when the caller is authenticated and lacks the
// role, which is final. But when the only thing missing is a session for that
// role that has merely expired, the session can be refreshed, and the client
// only tries on a 401. This is what tells the two apart.
//
// It classifies, it does not authenticate. The signature is verified with the
// access secret pinned to HS256 and only the expiry is ignored - a token signed
// with another secret, tampered with, or carrying `alg: none` is not classified.
// Nothing here becomes a candidate, loads an account, records a token version or
// satisfies any guard: a classified token only chooses 401 over 403 on a refusal
// that was going to happen anyway, and the refresh endpoint stays the only thing
// that can mint a session.
const expiredRole = (token: string, secret: string): Role | null => {
  try {
    const payload = jwt.verify(token, secret, {
      algorithms: ["HS256"],
      ignoreExpiration: true,
    }) as TokenPayload & { exp?: number };
    if (!payload?.id || !payload?.role) return null;
    // verify() with ignoreExpiration says the signature is good, not that the
    // token has expired. The expiry has to be read off the verified payload:
    // a token with no expiry at all is not an expired session.
    if (typeof payload.exp !== "number" || payload.exp * 1000 > Date.now()) {
      return null;
    }
    return payload.role;
  } catch {
    return null;
  }
};

const isAuthenticated = async (req: any, res: Response, next: NextFunction) => {
  try {
    // Token version each accepted identity was issued with, by account id. Old
    // tokens carry none, which counts as 0. Read here and by the freshness check
    // (isAuthenticatedFresh) on the sensitive routes.
    req.tokenVersions = {} as Record<string, number>;
    // Which methods each accepted identity proved, by account id. Old tokens carry no
    // `amr` at all, which counts as a password-only session - the admin guard is what
    // turns that into a refusal.
    req.authMethods = {} as Record<string, string[]>;
    const secret = process.env.ACCESS_TOKEN_SECRET as string;
    const bearerToken = req.headers.authorization?.split(" ")[1];
    // Row 299: `req.cookies` is undefined on a route that mounts this guard and
    // no cookie parser. Reading it directly threw a TypeError, and the catch at
    // the bottom of this function answers every throw with 401 "Token Invalid." -
    // so a missing parser presented as a dead session on every request, with
    // nothing logged. A null-safe read presents the same request as "no session
    // presented", which is what it actually is.
    const tokens = [
      ...ACCESS_TOKEN_COOKIE_NAMES.map((name) => req.cookies?.[name] ?? null),
      bearerToken,
    ].filter((value): value is string => Boolean(value));

    // Every candidate is verified before any of them is trusted. A dead token
    // can sit in front of a live one - an admin cookie next to a user cookie,
    // or a cookie next to a fresh bearer - and stopping at the first
    // signature-valid token refused the live session because of the dead one.
    const candidates: Candidate[] = [];
    const expiredRoles = new Set<Role>();
    for (const token of tokens) {
      try {
        // No algorithm pin here, unlike the classifier below: with a string secret
        // only HMAC verifies, so nothing else can pass today. If this ever moves to
        // an asymmetric key, pin it here too, or every expired-token case silently
        // degrades to the old 403.
        const payload = jwt.verify(token, secret) as TokenPayload;
        if (payload?.id && payload?.role) {
          candidates.push({ ...payload, tv: Number(payload.tv ?? 0) });
        }
      } catch (error) {
        // Not a usable token; try the next one. An expired one is classified so
        // the role guards can answer 401 for the role it names - jsonwebtoken
        // checks the signature before the expiry, so anything else here is not a
        // session anyone can refresh.
        if ((error as { name?: string })?.name === "TokenExpiredError") {
          const role = expiredRole(token, secret);
          if (role) expiredRoles.add(role);
        }
      }
    }
    req.expiredRoles = expiredRoles;

    if (candidates.length === 0) {
      const hasAnyCookie = ACCESS_TOKEN_COOKIE_NAMES.some(
        (name) => req.cookies?.[name] ?? null,
      );
      return res.status(401).json({
        message: hasAnyCookie
          ? "Unauthorized ! Token Invalid."
          : "Unauthorized ! Token Missing.",
      });
    }

    // One account read per distinct id, however many tokens point at it.
    const loadedUsers = new Map<string, AccountLike | null>();
    const loadedSellers = new Map<string, AccountLike | null>();
    const loadAccount = async (payload: Candidate): Promise<AccountLike | null> => {
      if (payload.role === "seller") {
        if (!loadedSellers.has(payload.id)) {
          loadedSellers.set(
            payload.id,
            (await prisma.sellers.findUnique({
              where: { id: payload.id },
              include: {
                shop: {
                  include: {
                    avatar: {
                      select: {
                        id: true,
                        url: true,
                      },
                    },
                  },
                },
              },
            })) as AccountLike | null,
          );
        }
        return loadedSellers.get(payload.id) ?? null;
      }
      if (!loadedUsers.has(payload.id)) {
        loadedUsers.set(
          payload.id,
          (await prisma.users.findUnique({
            where: { id: payload.id },
            include: {
              avatar: {
                select: {
                  id: true,
                  url: true,
                },
              },
            },
          })) as AccountLike | null,
        );
      }
      return loadedUsers.get(payload.id) ?? null;
    };

    const inspect = async (
      payload: Candidate,
    ): Promise<{ account: AccountLike } | Rejection> => {
      let account: AccountLike | null;
      try {
        account = await loadAccount(payload);
      } catch {
        // The lookup failed. That says nothing about this token, so it is a
        // refusal for this candidate only: a live session in another cookie must
        // not be refused because one unrelated read threw.
        return { status: 401, body: { message: "Unauthorized ! Token Invalid." } };
      }
      if (!account) {
        return { status: 401, body: { message: "Forbidden ! User/Seller not found." } };
      }
      // The token version is the account's session generation: a password change,
      // a reset or a logout bumps it. Old tokens carry no version and count as 0,
      // which is what an account that was never bumped carries too.
      if (payload.tv !== Number(account.tokenVersion ?? 0)) {
        return {
          status: 401,
          body: {
            message: "Your session has ended. Please sign in again.",
            code: "SESSION_STALE",
          },
        };
      }
      // An admin token only counts while the account is still an admin (a demoted admin loses access at once).
      if (payload.role === "admin" && account.role !== "admin") {
        return { status: 403, body: { message: "Forbidden" } };
      }
      if (account.isBlocked) {
        return { status: 403, body: { message: "Forbidden" } };
      }
      if (account.isDeleted) {
        // The one exception, and only where the route opted in: a closed buyer
        // reading its own orders. See allowClosedAccountOrderReads.
        //
        // Above the deletedAt branch on purpose. An admin deletion stamps both
        // fields at once, with deletedAt set to the moment of deletion - already
        // in the past - so testing the date first would refuse every buyer this
        // exception exists for and the feature would be dead on arrival. The
        // residual, written down rather than left to be discovered: a row with
        // isDeleted set and a *future* deletedAt would be admitted on the marked
        // routes before its date. Nothing writes that pair today; if something
        // ever does, this is the line to look at.
        if (closedAccountMayReadOrders(req)) return { account };
        return {
          status: 401,
          body: { message: "Account has been suspended or deleted." },
        };
      }
      if (account.deletedAt && new Date() > new Date(account.deletedAt)) {
        return {
          status: 401,
          body: {
            message:
              "Account deletion date has passed. Your account is no longer accessible.",
          },
        };
      }
      return { account };
    };

    // The first identity that is genuinely live becomes the request's identity.
    let primary: { payload: Candidate; account: AccountLike } | null = null;
    let firstRejection: Rejection | null = null;
    for (const payload of candidates) {
      const result = await inspect(payload);
      if ("account" in result) {
        primary = { payload, account: result.account };
        break;
      }
      // With nothing live, answer with the first token's reason, which is what a
      // request carrying only that token has always received, unless a later one
      // was refused as a dead session: that is the answer the client can act on.
      if (!firstRejection || (!isSessionStale(firstRejection) && isSessionStale(result))) {
        firstRejection = result;
      }
    }

    if (!primary) {
      const rejection: Rejection = firstRejection ?? {
        status: 401,
        body: { message: "Unauthorized ! Token Invalid." },
      };
      return res.status(rejection.status).json(rejection.body);
    }

    const { payload: primaryPayload, account: primaryAccount } = primary;
    if (primaryPayload.role === "seller") req.seller = primaryAccount;
    else req.user = primaryAccount;
    req.tokenVersions[primaryPayload.id] = primaryPayload.tv;
    req.authMethods[primaryPayload.id] = primaryPayload.amr ?? [];

    // A person can be logged in on several apps at once, and the apps share the
    // browser's cookies. The other roles' accounts load alongside so the role
    // guards (isSeller, isUser, isAdmin) can switch to the identity their route
    // needs instead of always acting as the first cookie in the list. Only live
    // ones load: a token older than the account's session is not a session, and
    // it must not record its own version over the primary's either.
    for (const payload of candidates) {
      if (
        payload.id === primaryPayload.id &&
        payload.role === primaryPayload.role
      )
        continue;
      const result = await inspect(payload);
      if (!("account" in result)) continue;
      const other = result.account;
      if (payload.role === "seller") req.seller = req.seller ?? other;
      else if (payload.role === "admin") req.admin = other;
      else req.user = req.user ?? other;
      req.tokenVersions[payload.id] = payload.tv;
      req.authMethods[payload.id] = payload.amr ?? [];
    }

    req.role = primaryPayload.role;
    return next();
  } catch {
    return res.status(401).json({ message: "Unauthorized ! Token Invalid." });
  }
};

export default isAuthenticated;
