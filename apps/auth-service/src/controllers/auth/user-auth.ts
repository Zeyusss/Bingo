import { omitPassword } from "../../utils/omit-password";
import { issueRefreshToken, retireRefreshToken, revokeRefreshToken, revokeRefreshTokensFromCookies, verifyRefreshToken, REFRESH_COOKIE_BY_ROLE } from "../../utils/refresh-tokens";
import { AuthError, ValidationError } from "@packages/error-handler/index";
import { NextFunction, Request, Response } from "express";
import { signAccessToken } from "../../utils/access-token";
import { OTP_PURPOSE, checkOtpRestrictions, sendOtp, trackOtpRequests, normalizePhone, validateRegistrationData, verifyUserRegistrationOtp as verifyOtp } from "../../utils/auth.helper";
import prisma from "@packages/libs/prisma";
import { collisionIds, findByAddress, normaliseEmail } from "@packages/utils/email";
import bcrypt from "bcryptjs";
import { DUMMY_PASSWORD_HASH } from "../../utils/dummy-password-hash";
import { hashPassword, rehashPasswordOnLogin } from "../../utils/password-hash";
import {
  clearAuthCookies,
  setAccessCookie,
  setRefreshCookie,
} from "../../utils/cookies/setCookie";
import { sendEmail } from "@packages/mail";
import { logger } from "./shared";
import { clearAccountFailures, recordAccountFailure } from "../../middleware/accountAttemptLimiter";
import { bumpTokenVersionFromCookies } from "../../utils/logout-sessions";
import { clearRefreshCookie, clearRefreshCookieNamed } from "../../utils/cookies/setCookie";
import { adminMfaSatisfied } from "@packages/libs/auth/admin-mfa";
import { carrySessionMarkers } from "@packages/libs/auth/recent-reauth";
import * as jwt from "jsonwebtoken";

// Which role each refresh cookie belongs to. The scan holds a name and a payload
// and has to know they agree; spelling the pairs out here from the same map the
// setters use means a renamed cookie cannot leave this behind.
const ROLE_BY_REFRESH_COOKIE: Record<string, "user" | "seller" | "admin"> = {
  [REFRESH_COOKIE_BY_ROLE.user]: "user",
  [REFRESH_COOKIE_BY_ROLE.seller]: "seller",
  [REFRESH_COOKIE_BY_ROLE.admin]: "admin",
};

// Register a new user
export const userRegistration = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  const requestId =
    (req.headers["x-request-id"] as string) ||
    `reg_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  const requestLogger = logger.forRequest(requestId, undefined, {
    ip: req.ip || req.connection?.remoteAddress,
    userAgent: req.headers["user-agent"],
  });

  try {
    const { email, name, phone } = req.body;

    await requestLogger.info("User registration attempt started", {
      metadata: { email, name, phone, registrationType: "user" },
    });

    validateRegistrationData(req.body, "user");

    // The address this account will hold, in the one form every identifier comparison uses: the
    // existence check below, the OTP throttle keys, and the row this route writes. A registration
    // stored with a capital is a login that only works with that capital.
    const address = normaliseEmail(email);
    const startTime = Date.now();
    // Tolerant on purpose, and this is the worse half of the defect: a row stranded by the read
    // flip is invisible to a normalised existence check, so a fresh registration with the same
    // address would create a SECOND account and strand the first one's orders with it. A lockout
    // is loud; a duplicate account is silent.
    const existing = await findByAddress(
      {
        byNormalised: (value) =>
          prisma.users.findMany({
            where: { emailNormalised: value },
            take: 2,
          }),
        byStoredEmail: (forms) =>
          prisma.users.findMany({ where: { email: { in: forms } }, take: 2 }),
      },
      email,
    );
    if (existing.kind === "many") {
      console.error(
        `userRegistration: ${existing.rows.length} user rows match one address (ids: ${collisionIds(existing.rows)}); refusing a second registration`,
      );
    }
    // A collision and a hit take the same path: two rows for one address is not a reason to
    // create a third account.
    const existingUser = existing.kind !== "none";
    const dbQueryTime = Date.now() - startTime;

    await requestLogger.dbQuery(
      "SELECT * FROM users WHERE email = ?",
      dbQueryTime,
      {
        metadata: { operation: "check_existing_user" },
      },
    );

    // Throttle first, and answer the same way whether or not the email is
    // already registered: a different answer here is an account-enumeration
    // oracle. When the email exists we just skip sending the OTP.
    await checkOtpRestrictions(address, OTP_PURPOSE.registerUser, req.ip);
    await trackOtpRequests(address, OTP_PURPOSE.registerUser, req.ip);

    if (existingUser) {
      await requestLogger.warning(
        "User registration for an email that already has an account; OTP skipped",
        {
          metadata: { email, reason: "duplicate_email" },
        },
      );
      return res.status(200).json({
        status: "success",
        message: "OTP sent to your email. Please check your inbox.",
      });
    }

    const otpStartTime = Date.now();
    const otpSent = await sendOtp(
      email,
      name,
      "user-activation-mail",
      OTP_PURPOSE.registerUser,
      req.ip,
    );
    const otpDuration = Date.now() - otpStartTime;

    if (otpSent) {
      await requestLogger.externalApiCall(
        "email-service",
        "/send-otp",
        otpDuration,
        200,
        {
          metadata: { email, otpType: "user-activation-mail" },
        },
      );

      await requestLogger.success("User registration OTP sent successfully", {
        metadata: { email, name },
      });
    } else {
      // The address already holds a live code, so this request made no call to the
      // mail service and mailed nothing. Recording the external call would put a
      // mail nobody received into the log, and the success line would claim it in
      // words; the refusal gets its own line instead, because it is the one event
      // on this route that an abuse read needs to see.
      await requestLogger.info(
        "User registration OTP refused: the address already holds a live code",
        { metadata: { email, otpType: "user-activation-mail" } },
      );
    }

    return res.status(200).json({
      status: "success",
      message: "OTP sent to your email. Please check your inbox.",
    });
  } catch (error: any) {
    await requestLogger.error(`User registration failed: ${error.message}`, {
      metadata: {
        error: error.name,
        email: req.body?.email,
      },
    });
    return next(error);
  }
};

// Verify OTP for user registration
export const verifyUserRegistrationOtp = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { email, otp, password, name, phone } = req.body;
    if (!email || !otp || !password || !name || !phone) {
      return next(
        new ValidationError(
          "Email, OTP, password, name, and phone are required",
        ),
      );
    }
    validateRegistrationData(req.body, "user");
    // The row this handler writes carries the normalised address, so the account it creates is
    // the one the login lookup will find.
    const address = normaliseEmail(email);
    // Prove the inbox first; only someone who read the OTP learns whether the
    // email already has an account.
    await verifyOtp(email, otp, OTP_PURPOSE.registerUser, req.ip);
    // Case-insensitive, like every other existence check: an exact normalised match is exactly
    // what misses a row written before this landed, and the answer here is a second account.
    const existing = await findByAddress(
      {
        byNormalised: (value) =>
          prisma.users.findMany({
            where: { emailNormalised: value },
            take: 2,
          }),
        byStoredEmail: (forms) =>
          prisma.users.findMany({ where: { email: { in: forms } }, take: 2 }),
      },
      email,
    );
    if (existing.kind === "many") {
      console.error(
        `verifyUserRegistrationOtp: ${existing.rows.length} user rows match one address (ids: ${collisionIds(existing.rows)}); refusing a second account`,
      );
      return next(
        new ValidationError("This address matches more than one account. Please contact support."),
      );
    }
    if (existing.kind === "one") {
      return next(new ValidationError("User already exists with this email"));
    }

    const hashedPassword = await hashPassword(password);

    const newUser = await prisma.users.create({
      data: {
        name,
        email: address,
        // The value every lookup asks for, written with the address itself so the two cannot
        // disagree.
        emailNormalised: address,
        phone: normalizePhone(phone) ?? phone,
        password: hashedPassword,
      },
      select: {
        id: true,
        name: true,
        email: true,
        phone: true,
        role: true,
        createdAt: true,
      },
    });

    await sendEmail(email, "Welcome to Bingo!", "user-welcome-mail", { name });

    return res.status(200).json({
      status: "success",
      message: "User registration successful",
      data: newUser,
    });
  } catch (error) {
    return next(error);
  }
};

// login user
export const userLogin = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  const requestId =
    (req.headers["x-request-id"] as string) ||
    `login_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  const requestLogger = logger.forRequest(requestId, undefined, {
    ip: req.ip || req.connection?.remoteAddress,
    userAgent: req.headers["user-agent"],
  });

  try {
    const { email, password } = req.body;

    await requestLogger.info("User login attempt started", {
      metadata: { email, loginType: "user" },
    });

    if (!email || !password) {
      await requestLogger.warning("Login failed: Missing credentials", {
        metadata: {
          reason: "missing_credentials",
          hasEmail: !!email,
          hasPassword: !!password,
        },
      });
      return next(new ValidationError("Email and password are required"));
    }

    const dbStartTime = Date.now();
    // The address is an identifier: one helper, so a capital or a pasted space resolves to the
    // row it names instead of a second account that does not exist.
    const address = normaliseEmail(email);
    // One case-insensitive read: the spelling a locked-out person types is the ordinary lowercase
    // one, and the row they cannot reach is the one stored with a capital. `take: 2` is what makes
    // "more than one row holds this address" something this code can see.
    const match = await findByAddress(
      {
        byNormalised: (value) =>
          prisma.users.findMany({
            where: { emailNormalised: value },
            take: 2,
          }),
        byStoredEmail: (forms) =>
          prisma.users.findMany({ where: { email: { in: forms } }, take: 2 }),
      },
      email,
    );
    if (match.kind === "many") {
      // Signing in on either row would put this person inside an account that may not be theirs.
      // The refusal is the one a wrong password gets, at the same cost and counted the same way:
      // answering differently because of what the database holds is an oracle, and this branch is
      // reachable by anyone who knows an address. The ids go to the log only.
      await requestLogger.authFailure("Address matches more than one account", {
        metadata: {
          email,
          reason: "address_collision",
          ids: collisionIds(match.rows),
        },
      });
      await bcrypt.compare(password, DUMMY_PASSWORD_HASH);
      await recordAccountFailure(address);
      return next(new AuthError("Invalid email or password"));
    }
    const user = match.kind === "one" ? match.row : null;
    const dbQueryTime = Date.now() - dbStartTime;

    await requestLogger.dbQuery(
      "SELECT * FROM users WHERE email = ?",
      dbQueryTime,
      {
        metadata: { operation: "user_lookup" },
      },
    );

    if (!user) {
      // Pay the same bcrypt cost as a real check, so the response time does not
      // answer whether this address has an account.
      await bcrypt.compare(password, DUMMY_PASSWORD_HASH);
      // Counted for invented addresses too, so the delay never says which
      // addresses are real.
      await recordAccountFailure(address);
      await requestLogger.authFailure("User not found", {
        metadata: { email, reason: "user_not_found" },
      });
      return next(new AuthError("Invalid email or password"));
    }

    const passwordCheckStart = Date.now();
    const isMatch = await bcrypt.compare(password, user.password!);
    const passwordCheckTime = Date.now() - passwordCheckStart;

    await requestLogger.performanceMetric(
      "password_check_duration",
      passwordCheckTime,
      "ms",
    );

    if (!isMatch) {
      await recordAccountFailure(address);
      await requestLogger.authFailure("Invalid password", {
        userId: user.id,
        metadata: { email, reason: "invalid_password" },
      });
      return next(new AuthError("Invalid email or password"));
    }

    // The password was right: this is not a guessing run, whatever the account
    // is or is not allowed to do next.
    await clearAccountFailures(address);
    // Converge a row written before normalisation to the form every lookup now asks for. The
    // filter carries the address that matched, so a concurrent change loses the race rather than
    // being overwritten by this read.
    if (match.kind === "one" && match.stored !== match.normalised) {
      try {
        await prisma.users.updateMany({
          where: { id: match.row.id, email: match.stored },
          // Both forms in one write: the address as stored, and the value every lookup asks for.
          data: { email: match.normalised, emailNormalised: match.normalised },
        });
      } catch (error: any) {
        // Best effort, and it must never fail the login: a second row already holding the
        // normalised form (P2002) is a collision to report, not a reason to refuse someone whose
        // password was right.
        console.error(
          `userLogin: could not converge user ${match.row.id} to the normalised address (${String(error?.code ?? error)}); the login continues`,
        );
      }
    }

    // Only someone who proved the password hears the account is restricted.
    // Answering before the compare let anyone test an address for "exists but
    // blocked" with a single request and no password, which is the account
    // list a credential-stuffing run wants first. admin.ts has always done it
    // in this order.
    if (user.isBlocked || user.isDeleted) {
      await requestLogger.securityEvent(
        `Login attempt on restricted account: ${user.isBlocked ? "blocked" : "deleted"}`,
        "medium",
        {
          userId: user.id,
          metadata: {
            email,
            isBlocked: user.isBlocked,
            isDeleted: user.isDeleted,
          },
        },
      );
      return res.status(403).json({
        message:
          "Your account is currently restricted. Please contact support or the site administration for assistance.",
        restricted: true,
      });
    }

    // A hash written at another cost keeps this login's timing different from a
    // miss, so it is rewritten at the shared one now, after the restriction
    // check: an account that is not being let in has nothing written for it. The
    // write is conditional on the row still holding the hash this login verified,
    // so a password change that landed in between is not undone by the old one.
    const storedHash = user.password;
    if (storedHash) {
      await rehashPasswordOnLogin(storedHash, password, (hashed) =>
        prisma.users.updateMany({
          where: { id: user.id, password: storedHash },
          data: { password: hashed },
        }),
      );
    }

    await requestLogger.debug("Clearing existing authentication cookies");
    clearAuthCookies(res);

    const tokenStartTime = Date.now();
    const accessToken = signAccessToken(user.id, "user", (user as any).tokenVersion);
    const refreshToken = await issueRefreshToken(user.id, "user", (user as any).tokenVersion);
    const tokenGenerationTime = Date.now() - tokenStartTime;

    await requestLogger.performanceMetric(
      "token_generation_duration",
      tokenGenerationTime,
      "ms",
      {
        userId: user.id,
      },
    );

    setAccessCookie(res, "user", accessToken);
    setRefreshCookie(res, "user", refreshToken);

    await requestLogger.authSuccess(user.id, {
      metadata: {
        email,
        loginMethod: "email_password",
        tokenExpiry: "15m",
        refreshTokenExpiry: "7d",
      },
    });

    return res.status(200).json({
      status: "success",
      message: "Login successful",
      user: { id: user.id, name: user.name, email: user.email },
    });
  } catch (error: any) {
    await requestLogger.error(`User login failed: ${error.message}`, {
      metadata: {
        error: error.name,
        email: req.body?.email,
      },
    });
    return next(error);
  }
};

// refresh token
export const refreshToken = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    const wantedRole = ["user", "seller", "admin"].includes(req.body?.role)
      ? (req.body.role as "user" | "seller" | "admin")
      : null;
    // Cookies only: a refresh token in an Authorization header tends to come
    // from a client that also stores it in JS-readable storage, which is
    // exactly where it must not live. When the app says which role it is
    // refreshing, only that cookie counts.
    //
    // The name is kept beside the value, for two things that both need it: a
    // refusal has to clear the cookies the browser actually sent, and a payload
    // has to belong to the cookie it arrived in. Values alone cannot answer
    // either question once they are filtered.
    const presented: { name: string; value: string | undefined }[] = wantedRole
      ? [
          {
            name: REFRESH_COOKIE_BY_ROLE[wantedRole],
            value: req.cookies[REFRESH_COOKIE_BY_ROLE[wantedRole]],
          },
        ]
      : [
          { name: REFRESH_COOKIE_BY_ROLE.admin, value: req.cookies[REFRESH_COOKIE_BY_ROLE.admin] },
          { name: REFRESH_COOKIE_BY_ROLE.user, value: req.cookies[REFRESH_COOKIE_BY_ROLE.user] },
          { name: REFRESH_COOKIE_BY_ROLE.seller, value: req.cookies[REFRESH_COOKIE_BY_ROLE.seller] },
        ];
    const refreshCandidates = presented.filter(
      (candidate): candidate is { name: string; value: string } => Boolean(candidate.value),
    );

    let decoded: Awaited<ReturnType<typeof verifyRefreshToken>> = null;
    // The token string that matched, so a session refused below can have its key
    // removed rather than left to be retried.
    let matchedToken: string | undefined;

    for (const candidate of refreshCandidates) {
      const payload = await verifyRefreshToken(candidate.value);
      // The token has to live in its own role's cookie. The scan takes the first
      // token that verifies, so without this a user token sitting in the admin
      // cookie is accepted - and the name it came from is then the only record of
      // which cookie to clear when the session is refused.
      if (
        payload &&
        ROLE_BY_REFRESH_COOKIE[candidate.name] === payload.role &&
        (!wantedRole || payload.role === wantedRole)
      ) {
        decoded = payload;
        matchedToken = candidate.value;
        break;
      }
    }

    if (!decoded) {
      // Everything that refuses here - a password change, a reset, a logout in
      // another tab, a replayed rotation, a token from the wrong role's cookie -
      // leaves the browser holding a credential the server will keep refusing, and
      // the clients only redirect, so the cookies that were presented are cleared.
      // Only those: a role the app merely asked for may have no cookie at all, and
      // clearing one it never sent would be a write nobody asked for.
      for (const candidate of refreshCandidates) {
        clearRefreshCookieNamed(res, candidate.name);
      }
      return next(
        new ValidationError("Unauthorized! No refresh token provided"),
      );
    }

    let account;

    if (decoded.role === "user" || decoded.role === "admin") {
      account = await prisma.users.findUnique({
        where: { id: decoded.id },
        include: {
          avatar: {
            select: {
              id: true,
              url: true,
            },
          },
        },
      });
    } else if (decoded.role === "seller") {
      account = await prisma.sellers.findUnique({
        where: { id: decoded.id },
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
      });
    }

    if (!account) {
      // The row this session belonged to is gone, so nothing will ever accept
      // this token again. Both halves go: the key, which nothing can present
      // once the cookie is gone, and the cookie itself. The clients sign out on
      // a refusal - the seller and admin apps on any failure, the buyer on a
      // protected route - and none of them can clear an httpOnly cookie, so
      // this refusal is the only place the loop ends.
      if (matchedToken) await revokeRefreshToken(matchedToken);
      clearRefreshCookie(res, decoded.role as "user" | "seller" | "admin");
      return next(new AuthError("Forbidden ! User/Seller not found"));
    }

    // The row is the authority on demotion, never on promotion.
    //
    // It used to be read for the role unconditionally, so an account whose row
    // says admin had its storefront session promoted on refresh: the new access
    // token went into admin_access_token, which isAuthenticated reads first, and
    // every later request was an admin one - chat (`req.role !== "user"`) and
    // the isUser blog routes refused the buyer, while the hasUserAccount routes
    // kept working because that guard only checks the account exists.
    //
    // A session's role is the one it was signed in as. An admin token whose
    // account is no longer an admin still drops to user, which is the case this
    // read exists for.
    const effectiveRole: "user" | "seller" | "admin" =
      decoded.role === "seller"
        ? "seller"
        : decoded.role === "admin" &&
            (account as { role?: string }).role === "admin"
          ? "admin"
          : "user";

    if (account.isBlocked || account.isDeleted) {
      // Same cookie, different decision about the key. The browser is told the
      // session is over and the client signs out, but it keeps an httpOnly
      // refresh cookie it cannot clear: every later protected request 401s,
      // each 401 triggers a refresh, and each refresh 401s again - a loop that
      // outlives the sign-out by the seven days the cookie has left.
      //
      // The key is left to live out those seven days on purpose. Whether a
      // restricted account should pick its session back up when the restriction
      // is lifted is a product question, and with the cookie gone nothing can
      // present the key anyway - the person signs in again, which is what they
      // would have to do with the cookie cleared either way.
      clearRefreshCookie(res, decoded.role as "user" | "seller" | "admin");
      return res.status(401).json({
        message:
          "Your account is currently restricted. Please contact support or the site administration for assistance.",
        restricted: true,
      });
    }

    // The refresh token names the session generation it was issued in, and this is
    // where that is checked - against the row just read, before anything is minted.
    // It is the one check that does not depend on the order the revoke and the
    // password write landed in: a login that compared the old password and issued
    // its key while a password change was writing leaves a key the revoke's scan
    // had already passed, and without this the version bump never reaches it.
    //
    // After the blocked/deleted branch on purpose: the account's real state is the
    // more useful thing to tell someone about their own account, and a stale
    // session on a restricted account would otherwise learn only that it is stale,
    // then learn the restriction a round trip later.
    //
    // A token with no version at all predates this check. Nothing can mint one -
    // the signature is required and every issue path now writes the version - so
    // it is accepted once and replaced by a versioned token on the way out; the
    // last one expires seven days after the deploy that shipped this.
    const sessionVersion = (decoded as { tv?: number }).tv;
    if (
      typeof sessionVersion === "number" &&
      sessionVersion !== Number((account as any).tokenVersion ?? 0)
    ) {
      if (matchedToken) await revokeRefreshToken(matchedToken);
      // The cookie is cleared here, not left to the client. Every client redirects
      // when its refresh fails (the buyer only on a protected route), and none of
      // them calls the logout endpoint, so without this the browser keeps
      // presenting a token the server already knows it will refuse - one dead
      // round trip per request until the next sign-in overwrites it.
      clearRefreshCookie(res, decoded.role as "user" | "seller" | "admin");
      return next(
        new AuthError("Your session has ended. Please sign in again.", "SESSION_STALE"),
      );
    }

    // An admin session that never proved a second factor does not survive a refresh either.
    // Enrolling one bumps the token version, which already ends these sessions; this is the
    // belt to that braces, and it covers the account that has no factor yet as well - such a
    // session can reach no admin route, so handing it a fresh token for another fifteen
    // minutes is only a loop. It ends here, and the next sign-in is the enrolment screen.
    if (effectiveRole === "admin" && !adminMfaSatisfied(decoded.amr)) {
      if (matchedToken) await revokeRefreshToken(matchedToken);
      clearRefreshCookie(res, "admin");
      return next(
        new AuthError("Your session has ended. Please sign in again.", "SESSION_STALE"),
      );
    }

    // `amr` travels from the refresh token into both new tokens: a session proves the same
    // methods it was minted with, and a refresh can never add one.
    const newAccessToken = signAccessToken(
      decoded.id,
      effectiveRole,
      (account as any).tokenVersion,
      decoded.amr,
    );

    // Rotate: a new token with a new id, the old one is retired.
    const newRefreshToken = await issueRefreshToken(
      decoded.id,
      effectiveRole,
      (account as any).tokenVersion,
      decoded.amr,
    );
    await retireRefreshToken(decoded);

    // The step-up markers are keyed on the session id, so the rotation that just replaced it
    // would silently end a password re-entry or a code entered a moment ago - the seller asked
    // for the password again seconds after proving it, the operator for a second code in a
    // minute. They move with the session, keeping the time each was written and whatever life
    // is left.
    //
    // Both markers, for either role: the carry used to run for an admin session only, which is
    // the half of this that was missing. A refresh that changes the role does not carry them -
    // the key names the role, and a session's marker belongs to the role it was signed in as,
    // not to the one it just became.
    if (effectiveRole === decoded.role) {
      const nextJti = (jwt.decode(newRefreshToken) as { jti?: string } | null)?.jti;
      if (nextJti) {
        try {
          await carrySessionMarkers(
            { role: decoded.role, id: decoded.id, jti: decoded.jti },
            { role: effectiveRole, id: decoded.id, jti: nextJti },
          );
        } catch (error) {
          // A marker that could not be carried costs one entry, not a session - but it is also the
          // reason a seller is asked for the password again inside the fifteen minutes the screen
          // promises, and a bare catch made that reason invisible: nothing recorded that the carry
          // had failed, so the row read like a session that never had a marker at all. Recorded and
          // continued, because a Redis blip is not a reason to sign someone out.
          await logger.warning(
            `re-auth marker not carried to the session this refresh minted: ${(error as Error)?.message}`,
          );
        }
      }
    }

    // A refresh can move a session between roles: a demoted admin comes back as a
    // user, and the rotation writes the user cookies. The cookie the browser
    // presented is under the old name and would otherwise sit there for good -
    // its key is retired so it cannot mint, but every later request presents it,
    // which is the dead round trip this whole change exists to remove. Cleared
    // here rather than at the refusal because this is where the two roles are
    // both in hand.
    if (effectiveRole !== decoded.role) {
      clearRefreshCookie(res, decoded.role as "user" | "seller" | "admin");
    }

    // The role decides the cookie names, not this branch: one call each, so a
    // name cannot be written here that the guards do not read.
    setAccessCookie(res, effectiveRole, newAccessToken);
    setRefreshCookie(res, effectiveRole, newRefreshToken);

    req.role = effectiveRole;
    return res.status(201).json({ success: true });
  } catch (error) {
    return next(error);
  }
};

//get logged in user info
export const getUser = async (req: any, res: Response, next: NextFunction) => {
  try {
    if (!req.user || !req.user.id) {
      return res.status(401).json({
        success: false,
        message: "User not authenticated or invalid user type",
      });
    }

    const user = await prisma.users.findUnique({
      where: { id: req.user.id },
      include: {
        avatar: {
          select: {
            id: true,
            url: true,
          },
        },
      },
    });

    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    return res.status(201).json({
      success: true,
      user: omitPassword(user),
    });
  } catch (error) {
    return next(error);
  }
};

// Logout user (clear cookies)
export const logoutUser = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    await revokeRefreshTokensFromCookies(req.cookies);
    // The access token is stateless, so revoking the refresh token alone leaves
    // it working for up to 15 more minutes. Logging out has to end the session,
    // not just the browser's copy of it.
    const { failed } = await bumpTokenVersionFromCookies(req.cookies);
    clearAuthCookies(res);
    return res.status(200).json({
      success: true,
      message: "Logged out successfully",
      // False when the cookies are gone but the access token could not be
      // invalidated: it stops working when it expires, at most 15 minutes.
      sessionEnded: failed === 0,
    });
  } catch (error) {
    return next(error);
  }
};
