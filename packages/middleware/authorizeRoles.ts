import { NextFunction, Response } from "express";
import { AuthError, ForbiddenError } from "../error-handler";

export const isSeller = (req: any, res: Response, next: NextFunction) => {
  // Logged in as something else first but holding a seller session too?
  // Switch to the seller identity for this route.
  if (req.role !== "seller" && req.seller) req.role = "seller";
  if (req.role !== "seller") {
    return next(new AuthError("Access Denied ! You are not a seller."));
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
    return next(new ForbiddenError("Access Denied ! You are not a seller."));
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
export const hasUserAccount = (req: any, res: Response, next: NextFunction) => {
  if (!req.user) {
    return next(new ForbiddenError("Access Denied ! A user account is required."));
  }
  next();
};

export const isUser = (req: any, res: Response, next: NextFunction) => {
  if (req.role !== "user" && req.user && req.user.role !== "admin") req.role = "user";
  if (req.role !== "user") {
    return next(new AuthError("Access Denied ! You are not a user."));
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
    // refuses with an AuthError (401). No route chains them (checked across every
    // isAdmin registration), and refusing is the intended answer if one ever
    // does.
    req.user = req.admin;
  }
  if (req.role !== "admin") {
    return next(new AuthError("Access Denied ! You are not an admin."));
  }
  next();
};
