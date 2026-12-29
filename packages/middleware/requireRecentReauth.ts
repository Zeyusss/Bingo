// The guard on the seller actions that can move their money: where it is paid to, and the order
// steps that release or write off what is owed.
//
// A session proves who the caller is, not that the person at the keyboard is the seller. So
// adding a destination, or changing the identifier on one, also needs a password re-entry
// within the last fifteen minutes, recorded per session and per class by
// packages/libs/auth/recent-reauth.ts when the password was actually checked.
//
// Three refusals, and none of them is a pass:
//
//   no seller on the request      a role guard did not run, or the session is not a
//                                 seller's. 401.
//   no marker for this session    no re-authentication on this browser, one that has aged
//                                 out, or a marker belonging to another account. 403 with
//                                 the rule's own words and REAUTH_REQUIRED, which is the
//                                 code the seller screen acts on by asking for the password.
//   the marker could not be read  Redis is down. 503, because "we could not check" is not
//                                 "the seller re-authenticated".
//
// One route the guard protects does not change where the money is sent: the seller's delivery
// step is what starts the shop's payout, so it asks for the same password, and it refuses in its
// own words (requireRecentReauthSaying) rather than telling the seller they are changing a
// destination they are not touching.
import { Response, NextFunction } from "express";
import { REFRESH_COOKIE_BY_ROLE } from "../libs/auth/cookie-options";
import {
  ReauthScope,
  recentAuthAt,
  sessionFromRefreshToken,
} from "../libs/auth/recent-reauth";
import { reauthRefusal } from "../utils/seller-payout-destinations";

const checkRecentReauth = async (
  req: any,
  res: Response,
  next: NextFunction,
  scope: ReauthScope,
  sentence?: string,
) => {
  const sellerId = req?.seller?.id;
  if (!sellerId) {
    return res.status(401).json({ message: "Unauthorized ! Token Missing." });
  }

  // The marker is keyed by the session, and the session is this browser's seller refresh
  // token. A refresh token for another account, or for another role, is not this seller's
  // session: it derives nothing, and the request is refused like a session with no marker.
  const session = sessionFromRefreshToken(
    req.cookies?.[REFRESH_COOKIE_BY_ROLE.seller],
  );
  const thisSession =
    session && session.role === "seller" && session.id === String(sellerId)
      ? session
      : null;

  let lastAuthAt: Date | null = null;
  if (thisSession) {
    try {
      lastAuthAt = await recentAuthAt(thisSession, scope);
    } catch {
      return res.status(503).json({
        message:
          "We could not check your recent sign-in. Please try again in a moment.",
        code: "REAUTH_UNAVAILABLE",
      });
    }
  }

  const refusal = reauthRefusal(sentence ? { lastAuthAt, sentence } : { lastAuthAt });
  if (refusal) {
    // The class travels with the refusal because the prompt that answers it has to record the
    // confirmation for this action and no other. It is the only thing the browser knows about
    // which marker to ask for, and the re-authentication route refuses a confirmation that
    // names none rather than writing one nobody reads.
    return res
      .status(403)
      .json({ message: refusal, code: "REAUTH_REQUIRED", scope });
  }
  return next();
};

/**
 * The guard on the routes that move a seller's money, for one class of action.
 *
 * The class is an argument rather than something the guard infers, because only the route knows
 * which action is in front of the seller, and the marker it reads is the marker for that action
 * alone: a confirmation to mark a parcel delivered does not satisfy this guard, and one to
 * change a payout destination does not satisfy the delivery step's.
 */
export const requireRecentReauth =
  (scope: ReauthScope) => (req: any, res: Response, next: NextFunction) =>
    checkRecentReauth(req, res, next, scope);

/**
 * The same guard, refusing in the words of the action it guards.
 *
 * The delivery step asks for the password for the same reason - it starts the shop's payout -
 * but it changes no destination, so it must not say it does. The sentence belongs to the route:
 * the guard knows the marker and the class, the route knows the action in front of the seller.
 */
export const requireRecentReauthSaying =
  (scope: ReauthScope, sentence: string) =>
  (req: any, res: Response, next: NextFunction) =>
    checkRecentReauth(req, res, next, scope, sentence);
