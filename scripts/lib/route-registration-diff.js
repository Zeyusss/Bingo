// Does this diff add a route registration to an admin route file?
//
// `tests/unit/admin-write-limiter.spec.ts` counts the real admin writes and pins the number, so a
// cut that adds an admin route reds it without touching the spec. Its own comment calls the number a
// canary: the failure is a reminder to look, not a defect, which is exactly the kind of red a lane
// should meet before the push rather than after it. The count is also the one thing a lane cannot
// see in a type-check, a lint or a unit run of the files it touched.
//
// The hook asks this question of the diff rather than running the spec on every push: the spec is a
// source scan over every route file, so running it always would charge every push for a red only a
// route change can cause.
const REGISTRATION = /^\+\s*(?:router|app|[A-Za-z_$][\w$]*[Rr]outer)\.(?:get|post|put|patch|delete)\s*\(/;
// The files the canary counts. It reads every route file; this arm only needs the ones a new admin
// write can appear in, which are the route files whose path names the admin service or an admin
// router.
const ADMIN_ROUTE_FILE = (path) => /(^|\/)routes\//.test(path) && /admin/i.test(path);

/**
 * The files whose added lines register a route, from a unified diff.
 *
 * Empty means the diff adds no registration in a file this arm watches, and the caller skips the
 * spec. A diff that cannot be read is the caller's problem, not this function's: it takes the text.
 */
function filesAddingARoute(diffText) {
  const files = [];
  let current = null;
  for (const line of String(diffText ?? "").split("\n")) {
    if (line.startsWith("+++ ")) {
      // `+++ b/path`, or `/dev/null` for a deletion - a deletion registers nothing.
      const path = line.slice(4).trim();
      current = path === "/dev/null" ? null : path.replace(/^b\//, "");
      continue;
    }
    if (current === null || !ADMIN_ROUTE_FILE(current)) continue;
    if (!REGISTRATION.test(line)) continue;
    if (!files.includes(current)) files.push(current);
  }
  return files;
}

module.exports = { filesAddingARoute, REGISTRATION, ADMIN_ROUTE_FILE };
