import { AuthError, ValidationError } from "@packages/error-handler/index";
import { NextFunction, Request, Response } from "express";
import { validatePasswordStrength, handleForgetPassword, verifyForgetPasswordOtp, isPasswordResetAllowed, consumePasswordResetGrant, sendPasswordChangedEmail } from "../../utils/auth.helper";
import prisma from "@packages/libs/prisma";
import {
  endAllSessionsOrFail,
  endStraySessionsAfterWrite,
} from "../../utils/end-sessions";
import bcrypt from "bcryptjs";
import { hashPassword } from "../../utils/password-hash";
import { tokenVersionBump } from "../../utils/token-version-guard";
import { REFRESH_COOKIE_BY_ROLE } from "@packages/libs/auth/cookie-options";
import {
  recordRecentAuth,
  sessionFromRefreshToken,
} from "@packages/libs/auth/recent-reauth";

// user forget password
export const userForgetPassword = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  await handleForgetPassword(req, res, next, "user");
};

// verify user forget password OTP
export const verifyUserForgetPasswordOtp = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  await verifyForgetPasswordOtp(req, res, next, "user");
};

// reset user password
export const userResetPassword = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { email, newPassword } = req.body;
    if (!email || !newPassword) {
      return next(new ValidationError("Email and new password are required"));
    }
    if (typeof email !== "string") {
      return next(new ValidationError("Invalid email"));
    }
    validatePasswordStrength(newPassword);

    if (!(await isPasswordResetAllowed("user", email))) {
      return res.status(403).json({
        success: false,
        message: "Password reset not authorized. Please verify your OTP first.",
      });
    }

    const user = await prisma.users.findUnique({
      where: { email },
    });
    if (!user) {
      return next(new ValidationError("User not found"));
    }
    const isSamePassword = await bcrypt.compare(newPassword, user.password!);
    if (isSamePassword) {
      return next(
        new ValidationError(
          "New password cannot be the same as the old password",
        ),
      );
    }

    const hashedPassword = await hashPassword(newPassword);
    // the old password may be in someone else's hands: end every session, and do
    // it before the write, so a revoke that fails leaves the password unchanged
    // instead of changed with the sessions still able to refresh
    await endAllSessionsOrFail("user", user.id);
    await consumePasswordResetGrant("user", email);
    await prisma.users.update({
      where: { email },
      data: { password: hashedPassword, tokenVersion: tokenVersionBump(user) },
    });
    // a login that landed between the revoke and this write has issued a refresh
    // key the scan already passed: end it, best effort
    await endStraySessionsAfterWrite("user", user.id);
    await sendPasswordChangedEmail(user.email, user.name, "user");

    return res.status(200).json({
      status: "success",
      message: "Password reset successfully",
    });
  } catch (error) {
    return next(error);
  }
};

// seller forget password
export const sellerForgetPassword = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  await handleForgetPassword(req, res, next, "seller");
};

// verify seller forget password OTP
export const verifySellerForgetPasswordOtp = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  await verifyForgetPasswordOtp(req, res, next, "seller");
};

// reset seller password
export const sellerResetPassword = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const { email, newPassword } = req.body;
    if (!email || !newPassword) {
      return next(new ValidationError("Email and new password are required"));
    }
    if (typeof email !== "string") {
      return next(new ValidationError("Invalid email"));
    }
    validatePasswordStrength(newPassword);

    if (!(await isPasswordResetAllowed("seller", email))) {
      return res.status(403).json({
        success: false,
        message: "Password reset not authorized. Please verify your OTP first.",
      });
    }

    const seller = await prisma.sellers.findUnique({
      where: { email },
    });
    if (!seller) {
      return next(new ValidationError("Seller not found"));
    }
    const isSamePassword = await bcrypt.compare(newPassword, seller.password!);
    if (isSamePassword) {
      return next(
        new ValidationError(
          "New password cannot be the same as the old password",
        ),
      );
    }
    const hashedPassword = await hashPassword(newPassword);
    // the old password may be in someone else's hands: end every session, and do
    // it before the write, so a revoke that fails leaves the password unchanged
    // instead of changed with the sessions still able to refresh
    await endAllSessionsOrFail("seller", seller.id);
    await consumePasswordResetGrant("seller", email);
    await prisma.sellers.update({
      where: { email },
      data: { password: hashedPassword, tokenVersion: tokenVersionBump(seller) },
    });
    // a login that landed between the revoke and this write has issued a refresh
    // key the scan already passed: end it, best effort
    await endStraySessionsAfterWrite("seller", seller.id);
    await sendPasswordChangedEmail(seller.email, seller.name, "seller");

    return res.status(200).json({
      status: "success",
      message: "Password reset successfully",
    });
  } catch (error) {
    return next(error);
  }
};

// update user password
export const updateUserPassword = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    const userId = req.user?.id;
    const { currentPassword, newPassword, confirmPassword } = req.body;

    if (!currentPassword || !newPassword || !confirmPassword) {
      return next(new ValidationError("All fields are required"));
    }

    if (newPassword !== confirmPassword) {
      return next(new ValidationError("New passwords do not match"));
    }

    validatePasswordStrength(newPassword);

    if (currentPassword === newPassword) {
      return next(
        new ValidationError(
          "New password cannot be the same as the current password",
        ),
      );
    }

    const user = await prisma.users.findUnique({
      where: { id: userId },
    });

    // One message for every failure here. A stolen access token must not be an
    // oracle that tells a guesser the account exists, has no password set, or
    // got the password right, and the route is throttled besides.
    const rejection = new AuthError("Current password is incorrect");

    if (!user || !user.password) {
      return next(rejection);
    }

    const isPasswordCorrect = await bcrypt.compare(
      currentPassword,
      user.password,
    );
    if (!isPasswordCorrect) {
      return next(rejection);
    }
    const hashedPassword = await hashPassword(newPassword);

    // end every session, the caller's included; access tokens live at most
    // 15 more minutes (stateless JWT), then everyone logs in again. Before the
    // write, not after it: a revoke that fails must leave the password alone.
    await endAllSessionsOrFail("user", userId);
    await prisma.users.update({
      where: { id: userId },
      data: { password: hashedPassword, tokenVersion: tokenVersionBump(user) },
    });
    // a login that landed between the revoke and this write has issued a refresh
    // key the scan already passed: end it, best effort
    await endStraySessionsAfterWrite("user", userId);
    await sendPasswordChangedEmail(user.email, user.name, "user");

    res.status(200).json({ message: "password updated successfully" });
  } catch (error) {
    return next(error);
  }
};

// update seller password
// Sellers had no way to change a password from a session they were already in:
// the only route was the email OTP reset, which is the wrong thing to require of
// the account that holds Stripe and payouts when it just wants to rotate a
// password it still knows.
export const updateSellerPassword = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  try {
    const sellerId = req.seller?.id;
    const { currentPassword, newPassword, confirmPassword } = req.body;

    if (!currentPassword || !newPassword || !confirmPassword) {
      return next(new ValidationError("All fields are required"));
    }

    if (newPassword !== confirmPassword) {
      return next(new ValidationError("New passwords do not match"));
    }

    validatePasswordStrength(newPassword);

    if (currentPassword === newPassword) {
      return next(
        new ValidationError(
          "New password cannot be the same as the current password",
        ),
      );
    }

    const seller = await prisma.sellers.findUnique({
      where: { id: sellerId },
    });

    // One message for every failure, exactly as the user route does it: a
    // stolen access token must not be an oracle that says the account exists,
    // has no password set, or got the password right, and the route is
    // throttled besides.
    const rejection = new AuthError("Current password is incorrect");

    if (!seller || !seller.password) {
      return next(rejection);
    }

    const isPasswordCorrect = await bcrypt.compare(
      currentPassword,
      seller.password,
    );
    if (!isPasswordCorrect) {
      return next(rejection);
    }

    const hashedPassword = await hashPassword(newPassword);

    // end every session, the caller's included; access tokens live at most
    // 15 more minutes (stateless JWT), then everyone logs in again. Before the
    // write, not after it: a revoke that fails must leave the password alone.
    await endAllSessionsOrFail("seller", sellerId);
    await prisma.sellers.update({
      where: { id: sellerId },
      data: {
        password: hashedPassword,
        tokenVersion: tokenVersionBump(seller),
      },
    });
    // a login that landed between the revoke and this write has issued a refresh
    // key the scan already passed: end it, best effort
    await endStraySessionsAfterWrite("seller", sellerId);
    await sendPasswordChangedEmail(seller.email, seller.name, "seller");

    res.status(200).json({ message: "password updated successfully" });
  } catch (error) {
    return next(error);
  }
};

// The seller's password re-entry, for the routes that can move their money.
//
// This is the mechanism the payout destination routes check: the seller types the password
// they already have, it is compared against the stored hash, and on a match the marker for
// this browser's session is written. No second factor, no new secret, and nothing weaker
// standing in for it - a caller who has not done this is refused at the destination route.
//
// The session is the seller refresh token's id, read from the signed httpOnly cookie, so
// the marker belongs to one browser: a re-authentication in one tab does not unlock another
// device, and a refresh starts a new session with no marker of its own.
export const reAuthSeller = async (req: any, res: Response, next: NextFunction) => {
  try {
    const sellerId = req.seller?.id;
    if (!sellerId) {
      return res.status(401).json({ message: "Unauthorized ! Token Missing." });
    }
    const password = typeof req.body?.password === "string" ? req.body.password : "";
    if (!password) {
      return next(new ValidationError("Enter your password."));
    }

    const session = sessionFromRefreshToken(
      req.cookies?.[REFRESH_COOKIE_BY_ROLE.seller],
    );
    if (!session || session.role !== "seller" || session.id !== String(sellerId)) {
      return res.status(403).json({
        success: false,
        message: "Sign in again before changing where your money is sent.",
        code: "SESSION_STALE",
      });
    }

    const seller = await prisma.sellers.findUnique({
      where: { id: sellerId },
      select: { id: true, password: true },
    });
    if (!seller) {
      return res.status(401).json({ message: "Forbidden ! User/Seller not found." });
    }
    if (!seller.password) {
      // No password on the account means there is nothing to re-check, so the honest answer
      // is that this account cannot re-authenticate yet rather than a pass.
      return res.status(409).json({
        success: false,
        message:
          "This account has no password set, so it cannot be re-confirmed. Set a password first.",
        code: "REAUTH_UNAVAILABLE",
      });
    }

    const matches = await bcrypt.compare(password, seller.password);
    if (!matches) {
      return res.status(401).json({
        success: false,
        message: "That password is not correct.",
        code: "REAUTH_FAILED",
      });
    }

    await recordRecentAuth(session);
    return res.status(200).json({
      success: true,
      message: "Confirmed. You can change your payout details for the next 15 minutes.",
    });
  } catch (error) {
    return next(error);
  }
};
