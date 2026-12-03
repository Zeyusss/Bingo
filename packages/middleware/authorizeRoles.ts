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
    req.user = req.user ?? req.admin;
  }
  if (req.role !== "admin") {
    return next(new AuthError("Access Denied ! You are not an admin."));
  }
  next();
};
