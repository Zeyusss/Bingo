import { signAccessToken } from "../../utils/access-token";
import { omitPassword } from "../../utils/omit-password";
import { issueRefreshToken } from "../../utils/refresh-tokens";
import { AuthError, ValidationError } from "@packages/error-handler/index";
import { NextFunction, Request, Response } from "express";
import prisma from "@packages/libs/prisma";
import bcrypt from "bcryptjs";
import { DUMMY_PASSWORD_HASH } from "../../utils/dummy-password-hash";
import { rehashPasswordOnLogin } from "../../utils/password-hash";
import { clearAccountFailures, recordAccountFailure } from "../../middleware/accountAttemptLimiter";
import { clearAuthCookies, setCookie } from "../../utils/cookies/setCookie";

// login admin
export const loginAdmin = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      return next(new ValidationError("Email and password are required"));
    }

    const user = await prisma.users.findUnique({ where: { email } });

    // One message for unknown emails, non-admins and wrong passwords: each
    // different answer would reveal which emails belong to admins. The compare
    // runs even when there is no admin account to compare against, so the
    // response time does not answer that question either.
    const isMatch = await bcrypt.compare(
      password,
      user && user.role === "admin" && user.password
        ? user.password
        : DUMMY_PASSWORD_HASH,
    );
    if (!user || user.role !== "admin" || !isMatch) {
      await recordAccountFailure(email);
      return next(new AuthError("Invalid email or password"));
    }
    await clearAccountFailures(email);
    // A hash written at another cost keeps this login's timing different from a
    // miss, so it is rewritten at the shared one now.
    if (user.password) {
      await rehashPasswordOnLogin(user.password, password, (hashed) =>
        prisma.users.update({ where: { id: user.id }, data: { password: hashed } }),
      );
    }
    // Only someone who proved the password hears the account is restricted.
    if (user.isBlocked || user.isDeleted) {
      return res.status(403).json({
        message:
          "Your account is currently restricted. Please contact support or the site administration for assistance.",
        restricted: true,
      });
    }

    clearAuthCookies(res);

    const accessToken = signAccessToken(user.id, "admin", (user as any).tokenVersion);
    const refreshToken = await issueRefreshToken(user.id, "admin");
    setCookie(res, "admin_refresh_token", refreshToken);
    setCookie(res, "admin_access_token", accessToken);

    res.status(200).json({
      message: "Login successful!",
      user: { id: user.id, email: user.email, name: user.name },
    });
  } catch (error) {
    return next(error);
  }
};

export const getLoggedInAdmin = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    const user = req.user;
    if (!user || user.role !== "admin") {
      return res.status(401).json({ message: "Not authenticated as admin" });
    }
    res.status(200).json({
      success: true,
      user: omitPassword(user),
    });
  } catch (error) {
    return next(error);
  }
};
