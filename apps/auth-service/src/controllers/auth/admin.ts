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
import {
  clearAuthCookies,
  setAccessCookie,
  setRefreshCookie,
} from "../../utils/cookies/setCookie";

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
    // Only someone who proved the password hears the account is restricted.
    if (user.isBlocked || user.isDeleted) {
      return res.status(403).json({
        message:
          "Your account is currently restricted. An administrator has to restore access before you can sign in again. The contact form on the site reaches one.",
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

    clearAuthCookies(res);

    const accessToken = signAccessToken(user.id, "admin", (user as any).tokenVersion);
    const refreshToken = await issueRefreshToken(user.id, "admin", (user as any).tokenVersion);
    setRefreshCookie(res, "admin", refreshToken);
    setAccessCookie(res, "admin", accessToken);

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
