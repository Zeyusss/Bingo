// The rule is written at the top of isAuthenticatedFresh.ts: a fresh session on
// the sensitive routes, admin actions among them. Twenty admin writes were
// registered without it across four route files, and the omission landed hardest
// on the money. This reads the route tables and fails on any admin write that does
// not carry the fresh guard, so the next one cannot slip in unnoticed.
import path from "path";
import { missingGuardReport, routesIn, routesMissingGuard } from "../helpers/route-table";

const ROUTE_FILES = [
  "apps/admin-service/src/routes/admin.routes.ts",
  "apps/order-service/src/routes/order.routes.ts",
  "apps/product-service/src/routes/product.routes.ts",
  "apps/product-service/src/routes/abandoned-cart.routes.ts",
  "apps/blog-service/src/routes/blog.routes.ts",
];

const ROOT = path.resolve(__dirname, "../..");
const WRITE_METHODS = ["POST", "PUT", "PATCH", "DELETE"];



// The reader is shared (tests/helpers/route-table.ts): bounding a route at the first `);` ran the
// slice past the route's own end whenever its chain contained a call, so a route that lost its
// guard still read as guarded by the next registration's.
const routes = ROUTE_FILES.flatMap((file) => routesIn(path.join(ROOT, file), file));
// `isAdmin` as a handle rather than as a substring: `chain.includes("isAdmin")` also matched a
// chain that merely mentioned it, and the guard question is which handle the route calls.
const adminWrites = routes.filter((r) => WRITE_METHODS.includes(r.method) && !routesMissingGuard([r], "isAdmin").length);

it("reads a route table big enough to police", () => {
  expect(routes.length).toBeGreaterThan(80);
  expect(adminWrites.length).toBeGreaterThanOrEqual(20);
});

it("gives every admin write a fresh session", () => {
  // The report names each route that lost the guard and the handle it carries instead, so a red
  // here says which route and which near-miss guard rather than only that a list is not empty.
  expect(missingGuardReport(adminWrites, "isAuthenticatedFresh")).toBe(
    "every route carries isAuthenticatedFresh",
  );
});
