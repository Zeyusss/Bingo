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
  ReauthScope,
  isReauthScope,
  recordRecentAuth,
  sessionFromRefreshToken,
} from "@packages/libs/auth/recent-reauth";

// user forget password
import { collisionIds, findByAddress, normaliseEmail } from "@packages/utils/email";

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
    // The address is an identifier here too: the reset grant key, the lookup and the write that
    // follows all have to name the same row, in the one normalised form the login now reads.
    const address = normaliseEmail(email);
    if (!email || !newPassword) {
      return next(new ValidationError("Email and new password are required"));
    }
    if (typeof email !== "string") {
      return next(new ValidationError("Invalid email"));
    }
    validatePasswordStrength(newPassword);

    if (!(await isPasswordResetAllowed("user", address))) {
      return res.status(403).json({
        success: false,
        message: "Password reset not authorized. Please verify your OTP first.",
      });
    }

    // Case-insensitive, so a row stored with a capital is reset-able by someone who types the
    // address the ordinary way. A person who gets the code and then cannot finish the reset is a
    // worse dead end than never getting the code.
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
      console.error(
        `resetUserPassword: ${match.rows.length} user rows match one address (ids: ${collisionIds(match.rows)}); refusing the reset`,
      );
      return next(
        new ValidationError("This address matches more than one account. Please contact support."),
      );
    }
    if (match.kind === "none") {
      return next(new ValidationError("User not found"));
    }
    const user = match.row;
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
    await consumePasswordResetGrant("user", address);
    // Keyed on the row this handler resolved, not on the address it matched: the two can differ
    // in case, and a write by address is the one that can miss.
    await prisma.users.update({
      where: { id: user.id },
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
    const address = normaliseEmail(email);
    if (!email || !newPassword) {
      return next(new ValidationError("Email and new password are required"));
    }
    if (typeof email !== "string") {
      return next(new ValidationError("Invalid email"));
    }
    validatePasswordStrength(newPassword);

    if (!(await isPasswordResetAllowed("seller", address))) {
      return res.status(403).json({
        success: false,
        message: "Password reset not authorized. Please verify your OTP first.",
      });
    }

    // Case-insensitive, for the same reason as the buyer handler above.
    const match = await findByAddress(
      {
        byNormalised: (value) =>
          prisma.sellers.findMany({
            where: { emailNormalised: value },
            take: 2,
          }),
        byStoredEmail: (forms) =>
          prisma.sellers.findMany({ where: { email: { in: forms } }, take: 2 }),
      },
      email,
    );
    if (match.kind === "many") {
      console.error(
        `resetSellerPassword: ${match.rows.length} seller rows match one address (ids: ${collisionIds(match.rows)}); refusing the reset`,
      );
      return next(
        new ValidationError("This address matches more than one account. Please contact support."),
      );
    }
    if (match.kind === "none") {
      return next(new ValidationError("Seller not found"));
    }
    const seller = match.row;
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
    await consumePasswordResetGrant("seller", address);
    // Keyed on the row, not the address it matched.
    await prisma.sellers.update({
      where: { id: seller.id },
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

/**
 * What the seller is told they confirmed, per class.
 *
 * One sentence each, and each names its own class and nothing beyond it: a seller who confirmed
 * to mark a parcel delivered must not read that they unlocked a payout change, and one who
 * confirmed a payout change must not read that the delivery step is open. The class is the
 * thing they proved, so it is the thing the reply names.
 */
const REAUTH_CONFIRMED: Record<ReauthScope, string> = {
  payout_destination:
    "Confirmed. You can change where this shop's money is sent for the next 15 minutes.",
  order_money:
    "Confirmed. You can mark an order delivered or close it as never collected for the next 15 minutes.",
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
// device. The class is the action the seller was stopped on, read from the body, so the marker
// belongs to that action: confirming to mark a parcel delivered leaves the payout destinations
// where they were, and confirming a payout change leaves the delivery step asking. That id rotates on every refresh, so the refresh route carries the marker to the id
// it mints, with whatever life is left (carrySessionMarkers in packages/libs/auth/recent-reauth.ts)
// - without that, a refresh landing seconds after this route wrote the marker ended the window
// the seller had just proved, and the password was asked for again inside the fifteen minutes
// this route's own reply promises.
export const reAuthSeller = async (req: any, res: Response, next: NextFunction) => {
  try {
    const sellerId = req.seller?.id;
    if (!sellerId) {
      return res.status(401).json({ message: "Unauthorized ! Token Missing." });
    }

    // Which action the seller is confirming for. The refusal that opened the prompt carried it
    // (requireRecentReauth puts it in the 403), and it comes back here so the marker is written
    // for that class alone.
    //
    // A confirmation that names no class, or one this deployment does not know, is refused
    // rather than recorded. Recording it would write a key nothing reads - the guard would then
    // refuse the replay, the prompt would open again, and the seller would confirm forever
    // without ever getting through. The sentence tells a browser running an old build what to
    // do about it, because that is the only way this happens.
    const scope = req.body?.scope;
    if (!isReauthScope(scope)) {
      return res.status(400).json({
        success: false,
        message: "This page is out of date. Reload it and confirm again.",
        code: "REAUTH_SCOPE_REQUIRED",
      });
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

    await recordRecentAuth(session, scope);
    return res.status(200).json({
      success: true,
      message: REAUTH_CONFIRMED[scope],
    });
  } catch (error) {
    return next(error);
  }
};
