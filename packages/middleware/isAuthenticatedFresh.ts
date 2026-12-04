import { NextFunction, Response } from "express";
import isAuthenticated from "./isAuthenticated";

// A session issued before the last password change or reset is refused here.
// Used only on the sensitive routes (payments and checkout, address and profile
// writes, seller shop and verification changes, admin actions). Everywhere else
// an old access token keeps working until it expires (15 minutes at most).
// The account is already loaded by isAuthenticated, so this costs no extra read.
export const sessionIsStale = (req: any): boolean => {
  const versions: Record<string, number> = req.tokenVersions ?? {};
  for (const account of [req.user, req.admin, req.seller]) {
    if (!account?.id) continue;
    const issued = versions[account.id];
    if (issued === undefined) continue;
    if (issued !== Number(account.tokenVersion ?? 0)) return true;
  }
  return false;
};

export const requireFreshSession = (req: any, res: Response, next: NextFunction) => {
  if (sessionIsStale(req)) {
    return res.status(401).json({
      message: "Your password changed. Please sign in again.",
      code: "SESSION_STALE",
    });
  }
  return next();
};

// isAuthenticated followed by the freshness check, as one handler.
const isAuthenticatedFresh = (req: any, res: Response, next: NextFunction) =>
  isAuthenticated(req, res, (err?: any) =>
    err ? next(err) : requireFreshSession(req, res, next),
  );

export default isAuthenticatedFresh;
