// Row 129: a role denial is a 403, not a 401. Every one of these guards is
// mounted after isAuthenticated, which is what answers 401 for a request with no
// session at all; by the time a role guard runs the caller is known and merely
// lacks the role. Answering 401 here told the admin client the session was dead:
// it refreshed, retried, and on a failed refresh logged a valid operator out
// mid-task, and the server logged a permissions mistake as an authentication
// failure.
import { NextFunction, Response } from "express";
import { REFRESH_COOKIE_BY_ROLE } from "../libs/auth/cookie-options";
import { AuthError, ForbiddenError } from "../error-handler";
import { MFA_REQUIRED_CODE, adminMfaSatisfied } from "../libs/auth/admin-mfa";

// The refusal a role guard returns. 403 by default: the caller is authenticated
// and lacks the role, which no retry can change.
//
// Two exceptions, and both mean the same thing to a client - you can still get
// this role, so refresh and retry - which is why both answer 401: it is the only
// status the clients refresh on.
//
//  1. The browser holds an access token for exactly this role that has merely
//     expired. isAuthenticated records those in `req.expiredRoles`, verifying the
//     signature with the access secret pinned to HS256, ignoring only the expiry
//     and reading the expiry off the verified payload. A forged token, one signed
//     with the refresh secret, `alg: none`, one with no expiry, or one for another
//     role is not recorded.
//  2. The browser holds this role's refresh cookie and no usable access token for
//     it. Presence, not liveness: a read of the refresh key would have to decide
//     what a rotated marker means and what to do when Redis is down, and getting
//     either wrong turns an outage into a refresh loop. A stale cookie costs one
//     refresh attempt, which fails and ends where the 403 would have, one round
//     trip later.
//
// Neither is an identity. `req.expiredRoles` and the cookie never become
// `req.user`, `req.seller` or `req.admin`, never write `req.tokenVersions`, never
// load an account row and never satisfy a guard; refresh stays the only thing that
// mints a session. Only this refusal branch reads either of them.
const denyRole = (
  req: any,
  role: "user" | "seller" | "admin",
  message: string,
) => {
  const expiredRoles: Set<string> | undefined = req?.expiredRoles;
  if (expiredRoles?.has(role)) {
    return new AuthError(
      `${message} Your session for this role has expired.`,
      "ACCESS_EXPIRED",
    );
  }
  if (req?.cookies?.[REFRESH_COOKIE_BY_ROLE[role]]) {
    return new AuthError(
      `${message} Your session for this role needs to be refreshed.`,
      "SESSION_REFRESHABLE",
    );
  }
  return new ForbiddenError(message);
};

export const isSeller = (req: any, res: Response, next: NextFunction) => {
  // Logged in as something else first but holding a seller session too?
  // Switch to the seller identity for this route.
  if (req.role !== "seller" && req.seller) req.role = "seller";
  if (req.role !== "seller") {
    return next(denyRole(req, "seller", "Access Denied ! You are not a seller."));
  }
  next();
};

export const isVerifiedSeller = (
  req: any,
  res: Response,
  next: NextFunction
) => {
  if (req.role !== "seller" && req.seller) req.role = "seller";
  if (req.role !== "seller") {
    return next(denyRole(req, "seller", "Access Denied ! You are not a seller."));
  }

  if (!req.seller?.isVerified) {
    return next(
      new ForbiddenError(
        "Access Denied ! Seller identity verification required.",
      ),
    );
  }

  next();
};

// Buyer routes act on a user account. A seller token carries no user record,
// so without this guard those routes crash with a 500 instead of a clean 403.
// Same denial shape as isUser for the same role, so the same recovery applies: a
// route that only needs a user account must not strand a buyer whose access
// token expired while another app's session is still live in the shared jar.
export const hasUserAccount = (req: any, res: Response, next: NextFunction) => {
  if (!req.user) {
    return next(
      denyRole(req, "user", "Access Denied ! A user account is required."),
    );
  }
  next();
};

export const isUser = (req: any, res: Response, next: NextFunction) => {
  if (req.role !== "user" && req.user && req.user.role !== "admin") req.role = "user";
  if (req.role !== "user") {
    return next(denyRole(req, "user", "Access Denied ! You are not a user."));
  }
  next();
};

export const isAdmin = (req: any, res: Response, next: NextFunction) => {
  if (req.role !== "admin" && req.admin) {
    req.role = "admin";
    // The operator, always - not only when `req.user` is empty.
    //
    // `req.user` is not always the admin on an admin route. isAuthenticated
    // loads every live identity and makes the first one primary; the cookie list
    // is fixed with admin_access_token first, so cookies alone always put the
    // admin on `req.user` and this line changes nothing. But an admin token that
    // arrives as an Authorization bearer behind a live buyer cookie is a later
    // candidate: the buyer becomes primary on `req.user` and the admin lands on
    // `req.admin`. Handlers on these routes read `req.user` as "who is acting"
    // - an audit row, a reviewer id, a notification's creator - so filling it
    // only when it was empty filed those records against the buyer and named no
    // operator at all.
    //
    // One interaction to know about before chaining guards: isUser switches
    // `req.role` to "user" for a non-admin `req.user`, so an isAdmin-then-isUser
    // route would today fall through to the buyer and pass. With this line
    // `req.user` is the admin, isUser leaves the role alone, and that route
    // refuses with a 403. No route chains them (checked across every
    // isAdmin registration), and refusing is the intended answer if one ever
    // does.
    req.user = req.admin;
  }
  if (req.role !== "admin") {
    return next(denyRole(req, "admin", "Access Denied ! You are not an admin."));
  }
  // The admin second factor, and the one place it is enforced.
  //
  // This guard is on every admin route in every service (scripts/check-route-guards.js
  // fails a registration that lacks it), so a session that has not proved a factor - one
  // minted before enrolment, or a password-only session a refresh carried forward - can
  // reach no admin surface at all: not a read, not a write, not the money routes.
  //
  // 403 with its own code, not 401: the session is valid and the caller is an admin, so
  // the client's answer is the sign-in screen rather than a refresh-and-retry, which
  // would mint the same password-only token again and loop.
  const adminId = req.admin?.id ?? req.user?.id;
  const methods = req.authMethods?.[adminId];
  if (!adminMfaSatisfied(methods)) {
    return next(
      new ForbiddenError(
        "Confirm a code from your authenticator app. Sign in again to enter one.",
        MFA_REQUIRED_CODE,
      ),
    );
  }
  next();
};
