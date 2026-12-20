import { Request, Response } from "express";

type Target = { get: (path: string, handler: (req: Request, res: Response) => unknown) => unknown };

// The clients are passed in by each service instead of being looked up here.
// A lookup by a computed module name is turned into a webpack context module
// that cannot find the aliased packages at runtime, which made every /ready
// answer 503 in the built services.
type DatabaseClient = { $runCommandRaw: (command: any) => PromiseLike<unknown> };
type RedisClient = { ping: () => Promise<unknown> };

const withTimeout = <T>(promise: Promise<T>, ms: number): Promise<T> => {
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<T>((_, reject) => {
    timer = setTimeout(() => reject(new Error("timeout")), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};

/**
 * Adds two routes to a service, before the internal token check so a load balancer can call them:
 *   GET /health  the process is up (no dependencies checked)
 *   GET /ready   MongoDB and Redis answer within 2 seconds
 * Pass the clients the service uses (required, so a missing argument is a type error); one that is left out is not checked.
 * `details` is for a number only the process itself can answer, such as how many
 * job records it failed to write since it booted (row 402). It is read on every
 * /health call and must be cheap; a details function that throws does not take
 * the liveness answer down with it. Keep it to what may be read without auth:
 * this route is mounted before the internal token check.
 */
export const mountHealthRoutes = (
  app: Target,
  service: string,
  deps: {
    database?: DatabaseClient;
    redis?: RedisClient;
    details?: () => Record<string, unknown>;
    // A condition only the process can answer, where "not ready" should fail the deploy's
    // smoke test and roll it back rather than stop the process: returns a sentence when the
    // deployment is misconfigured in a way that affects part of the product, or null. The
    // sentence is logged, not returned - /ready is unauthenticated.
    readiness?: () => string | null;
  },
) => {
  app.get("/health", (_req, res) => {
    let details: Record<string, unknown> = {};
    if (deps.details) {
      try {
        details = deps.details() ?? {};
      } catch (error) {
        console.error(`[${service}] /health: details failed:`, error);
        details = {};
      }
    }
    res.status(200).json({
      // Details first, so the liveness answer cannot be overwritten by one of
      // them: a caller passing a key named `status` would otherwise turn a 200
      // into a body that says the service is down. Details are for extra
      // numbers, not for redefining what /health answers.
      ...details,
      status: "ok",
      service,
      uptimeSeconds: Math.round(process.uptime()),
    });
  });

  app.get("/ready", async (_req, res) => {
    // The checks run side by side, each capped at 2 seconds, so the worst case
    // is about 2 seconds and stays inside a 5 second healthcheck timeout.
    const checks: Record<string, "ok" | "down"> = {};
    const probe = async (name: string, run: () => PromiseLike<unknown>) => {
      try {
        await withTimeout(Promise.resolve(run()), 2000);
        checks[name] = "ok";
      } catch (error) {
        console.error(`[${service}] /ready: ${name} check failed:`, error);
        checks[name] = "down";
      }
    };
    const probes: Promise<void>[] = [];
    if (deps.database) {
      const database = deps.database;
      probes.push(probe("database", () => database.$runCommandRaw({ ping: 1 })));
    }
    if (deps.redis) {
      const redis = deps.redis;
      probes.push(probe("redis", () => redis.ping()));
    }
    await Promise.all(probes);
    // Read last, so it can only ever add a failing check: a function that throws is a
    // refusal, not an exception, because a readiness probe that 500s tells a load balancer
    // less than one that says which check is down.
    if (deps.readiness) {
      let reason: string | null = null;
      try {
        reason = deps.readiness();
      } catch (error) {
        reason = `readiness check threw: ${(error as Error)?.message ?? error}`;
      }
      checks.deployment = reason ? "down" : "ok";
      if (reason) console.error(`[${service}] /ready: deployment check failed: ${reason}`);
    }
    const ready = Object.values(checks).every((v) => v === "ok");
    res.status(ready ? 200 : 503).json({ status: ready ? "ready" : "not ready", service, checks });
  });
};
