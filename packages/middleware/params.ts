import { BadRequestError } from "@packages/error-handler";

/**
 * Read one named route parameter as a string.
 *
 * Express 5 types `req.params.x` as `string | string[]`: a wildcard route
 * (`/*name`) yields an array of path segments. None of our routes use
 * wildcards today, but if one is added, an array reaching a database query as
 * an id would be wrong. This returns the string, and rejects an array or a
 * missing value with a 400 instead of passing it on or casting it away.
 */
export const pathParam = (
  req: { params: Record<string, string | string[] | undefined> },
  name: string
): string => {
  const value = req.params[name];
  if (typeof value !== "string") {
    throw new BadRequestError(`Invalid ${name}`);
  }
  return value;
};
