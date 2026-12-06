import { NextFunction, Response } from "express";

// Row 26: a buyer whose account an admin deleted can still read the orders they
// paid for.
//
// Deleting a buyer soft-deletes the users row alone - the orders are left on
// purpose so a seller can still fulfil what was paid for - but isAuthenticated
// then refused the buyer at the door, so the money already spent was unreachable:
// no tracking, no cancel while the order was still cancellable, no return or
// refund request, while the return window ran from delivery.
//
// The allowance is one named thing and it is opt-in per route. A route that
// mounts allowClosedAccountOrderReads sets the marker below, and only then does a
// deleted row become an identity. Every other route keeps today's 401.
//
// It lives in its own module rather than in isAuthenticated because it is mounted
// by route files: a route file that mocked isAuthenticated would otherwise lose
// the function it mounts, and a module whose whole export shape changes is one
// every existing mock has to be taught about.
export const CLOSED_ACCOUNT_ORDER_READS = "closed-account-order-reads";

export const allowClosedAccountOrderReads = (
  req: any,
  _res: Response,
  next: NextFunction,
) => {
  req[CLOSED_ACCOUNT_ORDER_READS] = true;
  next();
};

// The one predicate, read by isAuthenticated: a deleted row is an identity only
// when the route it reached said, by mounting the middleware above, that it is a
// read of that account's own orders.
export const closedAccountMayReadOrders = (req: any): boolean =>
  req[CLOSED_ACCOUNT_ORDER_READS] === true;
