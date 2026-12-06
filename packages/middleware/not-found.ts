import { Request, Response } from "express";

/**
 * The last handler a service registers, after every route: anything that reaches
 * it matched no route at all.
 *
 * Express's own answer is an HTML page ("Cannot GET /api/x"), which no client of
 * this API can read: the UIs parse JSON, and a body that is a document renders as
 * an empty error. So the one place that says "no such route" says it in the same
 * shape as every other failure.
 *
 * Mount it after the routers and before the error middleware, so a route that
 * throws still reaches that middleware instead of being answered here.
 */
export const notFoundHandler = (_req: Request, res: Response): void => {
  res.status(404).json({ status: "error", message: "Route not found" });
};
