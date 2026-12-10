import { NextFunction, Request, Response } from "express";
import { parseCorsOrigins } from "@packages/utils/cors-origins";
import { isSameOriginRequest } from "@packages/utils/request-origin";

// The check a GET that writes has to carry itself. `originBackstop` cannot cover
// these: it passes GET whatever the Origin, because a state-changing GET was
// outside its remit by design (STATE_CHANGING_METHODS). Rather than widen that
// set - a GET on a cookie route would then be refused for every caller that
// omits Origin, which is most scripts - the two reads that write ask here.
//
// Three branches, each decided rather than assumed:
// - Origin present: it must be one of CORS_ORIGINS, the same list the gateway
//   trusts, or it must be this request's own origin. This is the branch a browser
//   fetch from another site exercises, and the same-origin case is the branch a
//   form this API rendered exercises - a page we served is not a cross-site
//   request, whatever CORS_ORIGINS happens to name.
// - Origin absent, Sec-Fetch-Site present: refused when it says `cross-site`. A
//   browser that omits Origin on a cross-site request still says where it came
//   from, and that is the branch a top-level navigation, an <img> or a prefetch
//   exercises. `same-origin` and `same-site` pass: the UIs and the API are one
//   site in this deployment, and where they are not, COOKIE_SAME_SITE=none means
//   the cookie rides anyway and the Origin branch above is what decides.
// - Neither header: a non-browser caller - curl, a script, a service. There is
//   no Origin to judge and no cookie a browser could be tricked into sending, and
//   refusing here would break every script without protecting anything, because a
//   forger is a browser and a browser sends one of the two headers.
//
// What it does not do: it does not verify the Referer, and it does not prove the
// request came from our own page rather than a same-site one. It is the same
// strength as the backstop next to it, applied to the verb the backstop skips.
export const browserOriginRefusal = (
  allowed: readonly string[],
  req: Request,
): string | null => {
  const origin = req.headers.origin;
  if (origin) {
    if (allowed.includes(origin) || isSameOriginRequest(origin, req)) return null;
    return "Unsupported request origin.";
  }
  const site = req.headers["sec-fetch-site"];
  if (typeof site === "string" && site.toLowerCase() === "cross-site") {
    return "Unsupported request origin.";
  }
  return null;
};

// Read once, the same way the gateway reads it: one list, validated at boot.
const allowedOrigins = parseCorsOrigins(process.env.CORS_ORIGINS, process.env.NODE_ENV);

// Only the gateway insists on CORS_ORIGINS in production, so a deploy that sets
// it there alone leaves every other service on the localhost fallback - and these
// routes would then answer 403 to every real browser while the rest of the service
// kept working. That is the same shape as the CSRF cookie setting, where the
// required line invites exactly the deploy that breaks. This does not throw, so a
// service can still start; it says the deploy is broken, loudly, at boot.
if (
  process.env.NODE_ENV === "production" &&
  allowedOrigins.length > 0 &&
  allowedOrigins.every((o) => /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(o))
) {
  // eslint-disable-next-line no-console
  console.warn(
    "[require-browser-origin] CORS_ORIGINS is unset in production, so the browser " +
      "origin check on this service is still on its localhost fallback. Every browser " +
      "request to the routes that use it will answer 403. Set CORS_ORIGINS on this " +
      "service, not only on the gateway.",
  );
}

export const requireBrowserOrigin = (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  const refusal = browserOriginRefusal(allowedOrigins, req);
  if (refusal) {
    return res.status(403).json({ status: "error", message: refusal });
  }
  next();
  return;
};

export default requireBrowserOrigin;
