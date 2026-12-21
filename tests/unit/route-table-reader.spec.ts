// The route-table reader, driven on sources built to break it.
//
// It replaced six copies that ended a route at the first `);` after it. On a route whose chain
// carries a call of its own the slice ran into the next registration, so a route that had lost its
// guard still read as carrying the neighbour's - a case that could not fail. These sources are the
// shapes that decide whether the replacement is right: a paren inside a string, inside a line
// comment, inside a block comment, and the overrun itself, with the guard on the second route and
// absent from the first.
import fs from "fs";
import os from "os";
import path from "path";
import { chainHandles, missingGuardReport, registrationAt, routesIn, routesMissingGuard } from "../helpers/route-table";

const chain = (text: string) => registrationAt(text, text.indexOf("router."));

describe("a route is bounded at its own closing paren", () => {
  it("does not end on a paren inside a string", () => {
    const source = [
      'router.post("/a", guard(")"), limiter, handler);',
      'router.post("/b", guard, otherHandler);',
    ].join("\n");

    const first = chain(source);

    expect(first).toContain('guard(")")');
    expect(first).toContain("handler");
    // And it stopped before the second route: the neighbour is what used to be inside the slice.
    expect(first).not.toContain("otherHandler");
  });

  it("does not end on a paren inside a line comment", () => {
    const source = [
      'router.post("/a",',
      "  // the ceiling is 30 (a minute)",
      "  limiter,",
      "  handler",
      ");",
      'router.post("/b", otherHandler);',
    ].join("\n");

    const first = chain(source);

    expect(first).toContain("handler");
    expect(first).not.toContain("otherHandler");
  });

  it("does not end on a paren inside a block comment", () => {
    const source = [
      'router.post("/a",',
      "  /* the bucket (shared) counts on the account */",
      "  limiter,",
      "  handler",
      ");",
      'router.post("/b", otherHandler);',
    ].join("\n");

    const first = chain(source);

    expect(first).toContain("handler");
    expect(first).not.toContain("otherHandler");
  });

  it("reads a route that lost its guard as missing it, not as carrying the next one's", () => {
    // The exact defect: the first route has no guard and the second does. The old reader's slice
    // for the first ran into the second, so it answered "guarded".
    const source = [
      'router.post("/a", isAuthenticated, handler);',
      'router.post("/b", isAuthenticated, requireRecentReauthSaying("x"), handler);',
    ].join("\n");

    expect(chain(source)).not.toContain("requireRecentReauth");
  });
});

describe("a method the table does not list", () => {
  it("bounds a router.all registration at its own close rather than overrunning", () => {
    // `routesIn` reads five methods; `registrationAt` is what the specs that find a path literal
    // use, and it has to bound a registration it cannot name. Measured before the fix: the slice
    // carried the first route's arguments and then the whole of the second registration.
    const source = [
      'router.all("/a", isAuthenticated, handler);',
      'router.post("/b", isAuthenticated, otherHandler);',
    ].join("\n");
    const at = source.indexOf('"/a"');

    const first = registrationAt(source, at);

    expect(first).toContain("handler");
    expect(first).not.toContain("otherHandler");
  });
});

describe("a comment is not a guard", () => {
  it("does not read a middleware name out of the note above the route", () => {
    // The police matched `chain.includes("requireRecentReauth")`, so deleting the call and leaving
    // the comment that names packages/middleware/requireRecentReauth.ts kept it green. Comments
    // are blanked before a chain is returned, so the name has to be a handle in the chain.
    const source = [
      "// The guard lives in packages/middleware/requireRecentReauth.ts, see there.",
      'router.post("/a", isAuthenticated, handler);',
    ].join("\n");
    const at = source.indexOf('"/a"');

    const chainText = registrationAt(source, at);

    expect(chainText).toContain("handler");
    expect(chainText).not.toContain("requireRecentReauth");
  });
});

describe("the table it returns", () => {
  it("names each route's method and path from its own head", () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "routes-")), "routes.ts");
    fs.writeFileSync(
      file,
      [
        'router.get("/seller/one", isAuthenticated, handler);',
        'router.put("/seller/two/:id", isAuthenticated, requireRecentReauthSaying("y"), handler);',
      ].join("\n"),
    );

    const routes = routesIn(file, "routes.ts");

    expect(routes.map((route) => [route.method, route.path])).toEqual([
      ["GET", "/seller/one"],
      ["PUT", "/seller/two/:id"],
    ]);
    expect(routes[0].chain).not.toContain("requireRecentReauth");
    expect(routes[1].chain).toContain("requireRecentReauth");
  });
});

describe("a guard is matched as a handle, not as a substring", () => {
  const routes = (source: string) => {
    const chain = registrationAt(source, source.indexOf('"/a"'));
    return [{ where: "spec.ts:1", method: "POST", path: "/a", chain }];
  };

  it("does not accept a different guard whose name contains the wanted one", () => {
    // The shape the police could not see: `chain.includes("requireRecentReauth")` matched
    // `requireRecentReauthLater(...)`, so a route carrying a guard that is not the one the case
    // asks for read as carrying it.
    const [route] = routes('router.post("/a", requireRecentReauthLater, handler);');

    expect(chainHandles(route.chain)).toContain("requireRecentReauthLater");
    expect(routesMissingGuard([route], "requireRecentReauth")).toEqual([route]);
    expect(missingGuardReport([route], "requireRecentReauth")).toBe(
      "spec.ts:1 POST /a does not carry requireRecentReauth; it carries requireRecentReauthLater",
    );
  });

  it("accepts a guard in the family it is given, and only that family", () => {
    // `requireRecentReauthSaying` is the same guard with its own refusal sentence, so it counts -
    // but only because the family names it. Without the family it is a different handle, which is
    // what stops a third name joining by sharing a prefix.
    const [route] = routes('router.post("/a", requireRecentReauthSaying("Type it again."), handler);');

    expect(routesMissingGuard([route], "requireRecentReauth")).toEqual([route]);
    expect(routesMissingGuard([route], "requireRecentReauth", ["requireRecentReauthSaying"])).toEqual([]);
  });

  it("reads a bare reference as a handle and the registration itself as not one", () => {
    const [route] = routes('router.post("/a", isAuthenticated, userCsrf, handler);');

    expect(chainHandles(route.chain).sort()).toEqual(["handler", "isAuthenticated", "post", "userCsrf"]);
  });
});
