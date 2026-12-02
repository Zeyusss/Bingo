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

const checkInternalToken = (req: Request, res: Response, next: NextFunction) => {
  // Only GET / is exempt. Any future health check paths (e.g. /healthz, /status)
  // must be added here manually.
  if (req.method === "GET" && req.path === "/") {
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
