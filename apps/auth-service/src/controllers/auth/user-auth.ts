import { omitPassword } from "../../utils/omit-password";
import { issueRefreshToken, retireRefreshToken, revokeRefreshTokensFromCookies, verifyRefreshToken, REFRESH_COOKIE_BY_ROLE } from "../../utils/refresh-tokens";
import { AuthError, ValidationError } from "@packages/error-handler/index";
import { NextFunction, Request, Response } from "express";
import { signAccessToken } from "../../utils/access-token";
import { checkOtpRestrictions, sendOtp, trackOtpRequests, normalizePhone, validateRegistrationData, verifyUserRegistrationOtp as verifyOtp } from "../../utils/auth.helper";
import prisma from "@packages/libs/prisma";
import bcrypt from "bcryptjs";
import { DUMMY_PASSWORD_HASH } from "../../utils/dummy-password-hash";
import { hashPassword, rehashPasswordOnLogin } from "../../utils/password-hash";
import { clearAuthCookies, setCookie } from "../../utils/cookies/setCookie";
import { sendEmail } from "@packages/mail";
import { logger } from "./shared";
import { clearAccountFailures, recordAccountFailure } from "../../middleware/accountAttemptLimiter";
import { bumpTokenVersionFromCookies } from "../../utils/logout-sessions";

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

    const startTime = Date.now();
    const existingUser = await prisma.users.findUnique({
      where: { email },
    });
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
    await checkOtpRestrictions(email, "register", req.ip);
    await trackOtpRequests(email, "register", req.ip);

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
    await sendOtp(email, name, "user-activation-mail", "register", req.ip);
    const otpDuration = Date.now() - otpStartTime;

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
    // Prove the inbox first; only someone who read the OTP learns whether the
    // email already has an account.
    await verifyOtp(email, otp, "register", req.ip);
    const user = await prisma.users.findUnique({
      where: { email },
    });
    if (user) {
      return next(new ValidationError("User already exists with this email"));
    }

    const hashedPassword = await hashPassword(password);

    const newUser = await prisma.users.create({
      data: {
        name,
        email,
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
    const user = await prisma.users.findUnique({
      where: { email },
    });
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
      await recordAccountFailure(email);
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
      await recordAccountFailure(email);
      await requestLogger.authFailure("Invalid password", {
        userId: user.id,
        metadata: { email, reason: "invalid_password" },
      });
      return next(new AuthError("Invalid email or password"));
    }

    // The password was right: this is not a guessing run, whatever the account
    // is or is not allowed to do next.
    await clearAccountFailures(email);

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
    const refreshToken = await issueRefreshToken(user.id, "user");
    const tokenGenerationTime = Date.now() - tokenStartTime;

    await requestLogger.performanceMetric(
      "token_generation_duration",
      tokenGenerationTime,
      "ms",
      {
        userId: user.id,
      },
    );

    setCookie(res, "access_token", accessToken);
    setCookie(res, "refresh_token", refreshToken);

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
    const refreshCandidates = (
      wantedRole
        ? [req.cookies[REFRESH_COOKIE_BY_ROLE[wantedRole]]]
        : [
            req.cookies["admin_refresh_token"],
            req.cookies["refresh_token"],
            req.cookies["seller_refresh_token"],
          ]
    ).filter((value): value is string => Boolean(value));

    let decoded: Awaited<ReturnType<typeof verifyRefreshToken>> = null;

    for (const candidate of refreshCandidates) {
      const payload = await verifyRefreshToken(candidate);
      if (payload && (!wantedRole || payload.role === wantedRole)) {
        decoded = payload;
        break;
      }
    }

    if (!decoded) {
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
      return res.status(401).json({
        message:
          "Your account is currently restricted. Please contact support or the site administration for assistance.",
        restricted: true,
      });
    }

    const newAccessToken = signAccessToken(decoded.id, effectiveRole, (account as any).tokenVersion);

    // Rotate: a new token with a new id, the old one is retired.
    const newRefreshToken = await issueRefreshToken(decoded.id, effectiveRole);
    await retireRefreshToken(decoded);

    if (effectiveRole === "user") {
      setCookie(res, "access_token", newAccessToken);
      setCookie(res, "refresh_token", newRefreshToken);
    } else if (effectiveRole === "seller") {
      setCookie(res, "seller_access_token", newAccessToken);
      setCookie(res, "seller_refresh_token", newRefreshToken);
    } else {
      setCookie(res, "admin_access_token", newAccessToken);
      setCookie(res, "admin_refresh_token", newRefreshToken);
    }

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
