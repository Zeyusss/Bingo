import { Request, Response } from "express";

type Target = { get: (path: string, handler: (req: Request, res: Response) => unknown) => unknown };

const withTimeout = <T>(promise: Promise<T>, ms: number): Promise<T> =>
  Promise.race([
    promise,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error("timeout")), ms)),
  ]);

/**
 * Adds two routes to a service, before the internal token check so a load balancer can call them:
 *   GET /health  the process is up (no dependencies checked)
 *   GET /ready   MongoDB and Redis answer within 2 seconds
 */
export const mountHealthRoutes = (
  app: Target,
  service: string,
  deps: { database?: boolean; redis?: boolean } = { database: true, redis: true },
) => {
  app.get("/health", (_req, res) => {
    res.status(200).json({ status: "ok", service, uptimeSeconds: Math.round(process.uptime()) });
  });

  app.get("/ready", async (_req, res) => {
    const checks: Record<string, "ok" | "down"> = {};
    if (deps.database) {
      try {
        const { default: prisma } = await import("@packages/libs/prisma");
        await withTimeout((prisma as any).$runCommandRaw({ ping: 1 }), 2000);
        checks.database = "ok";
      } catch {
        checks.database = "down";
      }
    }
    if (deps.redis) {
      try {
        const { default: redis } = await import("@packages/libs/redis");
        await withTimeout(redis.ping(), 2000);
        checks.redis = "ok";
      } catch {
        checks.redis = "down";
      }
    }
    const ready = Object.values(checks).every((v) => v === "ok");
    res.status(ready ? 200 : 503).json({ status: ready ? "ready" : "not ready", service, checks });
  });
};
