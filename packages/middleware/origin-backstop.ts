import { NextFunction, Request, Response } from "express";

// CSRF backstop next to the SameSite=Lax cookies: a state-changing request
// that carries an Origin header must come from one of our own sites. API
// clients (curl, scripts, server-to-server) send no Origin and are unaffected;
// browsers always send one on cross-site POSTs, where a forgery dies here.
//
// What it does not do, so nobody reads more into it than is there:
// - A request with no Origin header passes. That is deliberate (see above) and
//   it is also why this is a backstop and not the whole control.
// - GET, HEAD and OPTIONS pass whatever the Origin. A route that changes state
//   on a GET is outside this check.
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
