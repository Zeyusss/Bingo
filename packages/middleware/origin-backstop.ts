import { NextFunction, Request, Response } from "express";

// CSRF backstop next to the SameSite=Lax cookies: a state-changing request
// that carries an Origin header must come from one of our own sites. API
// clients (curl, scripts, server-to-server) send no Origin and are unaffected;
// browsers always send one on cross-site POSTs, where a forgery dies here.
//
// What it does not do, so nobody reads more into it than is there:
// - A request with no Origin header passes. That is deliberate (see above) and
//   it is also why this is a backstop and not the whole control.
// - GET, HEAD and OPTIONS pass whatever the Origin, by design. A state-changing
//   GET on a cookie-authenticated route is outside this protection: Lax cookies
//   ride a cross-site top-level navigation, the handler reads the cookie, and
//   Four such routes used to write something, and row 289 settled each one:
//   order-service verify-payment-session became a POST, so it is behind this check
//   like every other write; recommendation-service get-recommendation-products and
//   admin-service chat messages carry `requireBrowserOrigin` per handler
//   (packages/middleware/require-browser-origin.ts), which is this same check
//   applied to the verb this middleware skips; product-service unsubscribe-by-link
//   takes a signed token and no cookie, and says so in the checker's allowance
//   register with a `signed-link` basis. scripts/check-route-guards.js now refuses
//   a GET that writes through prisma or redis unless it carries that check or has
//   such an entry, so the next one is caught rather than found.
// - Lax does not separate sibling subdomains (shop.x.com and api.x.com are one
//   site), and with COOKIE_SAME_SITE=none the cookie rides every cross-site
//   request. In both layouts this check is the only CSRF control left.
export const STATE_CHANGING_METHODS: ReadonlySet<string> = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export const originBackstop = (allowed: readonly string[]) => {
  const allowedOrigins = new Set(allowed.map((o) => o.trim()));
  return (req: Request, res: Response, next: NextFunction) => {
    const origin = req.headers.origin;
    if (STATE_CHANGING_METHODS.has(req.method) && origin && !allowedOrigins.has(origin)) {
      return res.status(403).json({ status: "error", message: "Unsupported request origin." });
    }
    next();
    return;
  };
};

export default originBackstop;
