import { NextFunction, Response } from "express";
import { REFRESH_COOKIE_BY_ROLE } from "../libs/auth/cookie-options";
import { recentAdminMfaAt, sessionFromRefreshToken } from "../libs/auth/recent-reauth";
import {
  STEP_UP_REQUIRED_CODE,
  STEP_UP_UNAVAILABLE_CODE,
  stepUpRefusal,
} from "../libs/auth/admin-mfa";

// The guard on the admin actions that move money.
//
// A session proves who the caller is and that a second factor was presented when it was
// minted; on a twelve-hour session that is not the same as the person at the keyboard now.
// So a withdrawal decision, the record of a hand payout and a case decision also need a
// code entered within the last fifteen minutes, recorded per session by
// packages/libs/auth/recent-reauth.ts when a code actually verified.
//
// The shape is the seller's payout-destination guard's, deliberately: 403 with
// REAUTH_REQUIRED and a sentence the screen can act on, and 503 REAUTH_UNAVAILABLE when
// the marker could not be read, because "we could not check" is not "they re-entered it".
// A request with no admin identity at all is a 401, the same answer every guard gives for
// a missing session.
export const requireRecentAdminMfa = async (
  req: any,
  res: Response,
  next: NextFunction,
) => {
  const adminId = req?.admin?.id ?? (req?.user?.role === "admin" ? req.user?.id : null);
  if (!adminId) {
    return res.status(401).json({ message: "Unauthorized ! Token Missing." });
  }

  // Keyed on this browser's admin refresh session, so a code entered in one browser does
  // not unlock another device, and a session that has ended takes its marker with it.
  const session = sessionFromRefreshToken(req.cookies?.[REFRESH_COOKIE_BY_ROLE.admin]);
  const thisSession =
    session && session.role === "admin" && session.id === String(adminId) ? session : null;

  let lastAt: Date | null = null;
  if (thisSession) {
    try {
      lastAt = await recentAdminMfaAt(thisSession);
    } catch {
      return res.status(503).json({
        message:
          "We could not check your recent code. Please try again in a moment.",
        code: STEP_UP_UNAVAILABLE_CODE,
      });
    }
  }

  const refusal = stepUpRefusal({ lastAt });
  if (refusal) {
    return res.status(403).json({ message: refusal, code: STEP_UP_REQUIRED_CODE });
  }
  return next();
};

export default requireRecentAdminMfa;
