// The pre-push arm that meets the admin write canary before the push.
//
// `tests/unit/admin-write-limiter.spec.ts` pins the number of real admin writes, so a cut adding an
// admin route reds it without touching the spec - a red no lane's type-check or touched-file run can
// see. The hook asks this module whether the diff adds such a registration, and runs that spec when
// it does.
const { filesAddingARoute } = require("../../scripts/lib/route-registration-diff.js");

const diffOf = (path: string, added: string[]) =>
  ["diff --git a/x b/x", `--- a/${path}`, `+++ b/${path}`, ...added.map((line) => `+${line}`)].join("\n");

describe("a diff that adds a route registration in an admin route file", () => {
  it("names the file when a router registers a new admin route", () => {
    const diff = diffOf("apps/admin-service/src/routes/admin-order.routes.ts", [
      'router.post("/orders/:id/refund", adminOrderRefund);',
    ]);
    expect(filesAddingARoute(diff)).toEqual(["apps/admin-service/src/routes/admin-order.routes.ts"]);
  });

  it("says nothing when the diff only changes a handler body", () => {
    const diff = diffOf("apps/admin-service/src/routes/admin-order.routes.ts", ["  const limit = 20;"]);
    expect(filesAddingARoute(diff)).toEqual([]);
  });

  it("ignores a registration in a route file that is not the admin's", () => {
    const diff = diffOf("apps/order-service/src/routes/order.routes.ts", ['router.get("/orders", listOrders);']);
    expect(filesAddingARoute(diff)).toEqual([]);
  });

  it("does not read a removed registration as an added one", () => {
    const diff = [
      "--- a/apps/admin-service/src/routes/admin-order.routes.ts",
      "+++ b/apps/admin-service/src/routes/admin-order.routes.ts",
      '-router.post("/orders/:id/refund", adminOrderRefund);',
    ].join("\n");
    expect(filesAddingARoute(diff)).toEqual([]);
  });

  it("reads the file each hunk belongs to, not the first one in the diff", () => {
    const diff = [
      "--- a/apps/order-service/src/routes/order.routes.ts",
      "+++ b/apps/order-service/src/routes/order.routes.ts",
      '+router.get("/orders", listOrders);',
      "--- a/apps/admin-service/src/routes/admin-user.routes.ts",
      "+++ b/apps/admin-service/src/routes/admin-user.routes.ts",
      '+router.patch("/users/:id", adminUpdateUser);',
    ].join("\n");
    expect(filesAddingARoute(diff)).toEqual(["apps/admin-service/src/routes/admin-user.routes.ts"]);
  });
});
