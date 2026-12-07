import { timingSafeEqual } from "crypto";
import { Request, Response, NextFunction } from "express";

const safeEqual = (a: string, b: string) => {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  return (
    bufA.length === bufB.length &&
    // the node types want a plain Uint8Array here, a Buffer is one at runtime
    timingSafeEqual(bufA as unknown as Uint8Array, bufB as unknown as Uint8Array)
  );
};

/**
 * Admission, not identity.
 *
 * This proves one thing: the request reached the service through the gateway,
 * which is the only writer of x-internal-service-token. It does not say who is
 * calling. The gateway stamps the header on every proxied request, a signed-in
 * buyer's included, so a valid token here is equally consistent with a user's
 * click and with another service's call. It cannot tell them apart and it must
 * never be asked to.
 *
 * Two services are outside that sentence and the reason is worth knowing before
 * relying on it: logger-service requires the variable at boot but mounts nothing,
 * so its one HTTP route and its websocket never see the header - the websocket
 * does its own cookie-based admin check - and kafka-service has no HTTP surface
 * at all. A request that reaches logger's HTTP route did not prove it came
 * through the gateway, because nothing there looks.
 *
 * So nothing may read this header as an identity, and no route may authorize on
 * it alone. Identity comes from the session (isAuthenticated) or from a role
 * guard (authorizeRoles), and both read tokens a client cannot mint. A route
 * with only this middleware in front of it is reachable by anyone who can reach
 * the gateway, which is everyone.
 *
 * tests/unit/internal-token-is-not-identity.spec.ts pins both halves: a valid
 * token with no session is refused by a route that requires one, and no source
 * file in the repo turns this header into req.user, req.seller or req.role.
 */
const checkInternalToken = (req: Request, res: Response, next: NextFunction) => {
  // Only GET /, /health and /ready are exempt (load balancer checks).
  if (req.method === "GET" && ["/", "/health", "/ready"].includes(req.path)) {
    return next();
  }

  const expected = process.env.INTERNAL_SERVICE_TOKEN;
  const token = req.headers["x-internal-service-token"];

  // No configured token means nothing can be trusted, so reject everything.
  if (!expected || typeof token !== "string" || !safeEqual(token, expected)) {
    return res.status(403).json({ status: "error", message: "Forbidden" });
  }

  next();
};

export default checkInternalToken;
