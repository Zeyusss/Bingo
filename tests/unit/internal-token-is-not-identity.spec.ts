// The internal service token is admission, not identity.
//
// The gateway stamps x-internal-service-token on every proxied request, a
// signed-in buyer's included, so a valid token at a service proves only that the
// request came through the gateway. It cannot tell a user's request from another
// service's, and the moment something reads it as "this is a service, so trust
// it", every user's request becomes a service call.
//
// Nothing here stubs the guards: checkInternalToken and isAuthenticated are the
// real handlers and the only mock is Prisma. The two things that could regress
// are both tested - a valid token standing in for a session, and a source file
// turning the header into req.user.
import express from "express";
import { once } from "events";
import { readFileSync, readdirSync, statSync } from "fs";
import { join, relative } from "path";

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    users: { findUnique: jest.fn() },
    sellers: { findUnique: jest.fn() },
  },
}));

import prisma from "@packages/libs/prisma";
import checkInternalToken from "@packages/middleware/check-internal-token";
import isAuthenticated from "@packages/middleware/isAuthenticated";

const TOKEN = "internal-secret";
process.env.INTERNAL_SERVICE_TOKEN = TOKEN;

const db = prisma as any;

const app = express();
app.use(express.json());
// The guards read req.cookies, so the test puts them there. cookie-parser would
// be the obvious choice, but the scanner treats a cookie middleware with no CSRF
// as a finding, and this is a test server with no browser in front of it.
app.use((req: any, _res: any, next: any) => {
  req.cookies = Object.fromEntries(
    String(req.headers.cookie ?? "")
      .split(";")
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => {
        const eq = part.indexOf("=");
        return [part.slice(0, eq), part.slice(eq + 1)];
      }),
  );
  next();
});
app.use(checkInternalToken);

// What the middleware leaves behind on a request that carried the token.
app.get("/probe", (req: any, res: any) =>
  res.status(200).json({
    user: req.user ?? null,
    seller: req.seller ?? null,
    admin: req.admin ?? null,
    role: req.role ?? null,
  }),
);

// A route that requires a session, the way every product route does.
app.get("/session-only", isAuthenticated, (_req: any, res: any) => res.status(200).json({ ok: true }));

let server: any;
let base = "";

beforeAll(async () => {
  server = app.listen(0);
  await once(server, "listening");
  base = `http://127.0.0.1:${server.address().port}`;
});

afterAll(() => server?.close());

beforeEach(() => {
  jest.clearAllMocks();
  db.users.findUnique.mockResolvedValue(null);
  db.sellers.findUnique.mockResolvedValue(null);
});

const get = (path: string, headers: Record<string, string> = {}) => fetch(`${base}${path}`, { headers });

it("refuses a route that requires a session when the only credential is the internal token", async () => {
  const res = await get("/session-only", { "x-internal-service-token": TOKEN });

  expect(res.status).toBe(401);
  // The session guard's own sentence: the token was not looked at as one.
  expect((await res.json()).message).toMatch(/Token Missing/);
});

it("leaves no identity on the request it admits", async () => {
  const res = await get("/probe", { "x-internal-service-token": TOKEN });

  expect(res.status).toBe(200);
  // Admitted, and nobody. Anything downstream that reads req.user gets nothing
  // rather than a caller it was never told.
  expect(await res.json()).toEqual({ user: null, seller: null, admin: null, role: null });
});

it("still refuses a request that never came through the gateway", async () => {
  const res = await get("/probe");

  expect(res.status).toBe(403);
});

// The other half: the header cannot become an identity anywhere in the source,
// not just in the middleware this spec drives.
//
// This half is a source-text guard. It pins which files name the header and which
// of them may, not what any of them does with it: a reader that trusts the token as
// an identity, checks it against the wrong secret, or compares it with `==` would
// pass every assertion below. The two cases above the line are the behavioural
// ones. Treat this as a tripwire on the shape of the tree, not as a security proof.
const ROOTS = ["apps", "packages"];

const sourceFiles = (dir: string, out: string[] = []): string[] => {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === ".next" || entry === "dist") continue;
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) sourceFiles(path, out);
    else if (/\.(ts|tsx)$/.test(entry)) out.push(path);
  }
  return out;
};

describe("the header in the source", () => {
  const files = ROOTS.flatMap((root) => sourceFiles(join(__dirname, "../..", root)));
  // Header names are case-insensitive at runtime, so the scan is too: a file
  // reading X-Internal-Service-Token reads the same header and must be seen.
  const HEADER = /x-internal-service-token/i;
  const read = (path: string) => readFileSync(path, "utf8");
  const rel = (path: string) => relative(join(__dirname, "../.."), path).replace(/\\/g, "/");
  const abs = (path: string) => join(__dirname, "../..", path);
  const namers = files.filter((path) => HEADER.test(read(path))).map(rel).sort();

  // The gateway, and nothing else, puts the token on a request it proxies. A writer
  // sets the header - a bracket assignment or a set() call - and does not read it, so
  // a second writer fails this case on its own rather than being added to a list of
  // names. The variable it assigns through is deliberately not part of the pattern:
  // naming `headers` would only catch writers that happened to call it that.
  const WRITES =
    /(?:\[\s*["'`]x-internal-service-token["'`]\s*\]\s*=|headers\.set\(\s*["'`]x-internal-service-token["'`])/i;
  const WRITER = "apps/api-gateway/src/main.ts";
  // The middleware that admits a request on the token and leaves no identity on it.
  const MIDDLEWARE = "packages/middleware/check-internal-token.ts";

  /**
   * Every other surface that names the header, with the reason it may.
   *
   * A name here is a deliberate act with an argument attached, not an append to a
   * count: adding a reader means adding a file to this object and saying why that
   * surface may hold the token and why a user cannot reach it. An entry with no
   * reason fails the last case below.
   */
  const ALLOWED_NAMERS: Record<string, string> = {
    "apps/user-ui/src/utils/seller-read-endpoint.ts":
      "Sends it on the storefront server's own call to seller-service when the " +
      "deployment gives it a direct address, because the shop page's read is one " +
      "process reading one shop for every shopper and the gateway's per-address " +
      "limit turns that into a ceiling on the whole site. A user cannot reach it: " +
      "the token comes from a server-side variable with no NEXT_PUBLIC_ prefix, so " +
      "Next never inlines it into a client bundle, and this module runs on the " +
      "server. It attaches the header to an outbound request; it does not read it.",
  };

  it("is written by exactly one file, the gateway", () => {
    // A second writer is a failure here, whatever it is called and wherever it sits.
    expect(namers.filter((path) => WRITES.test(read(abs(path))))).toEqual([WRITER]);
  });

  it("is read by the middleware that admits a request and leaves no identity on it", () => {
    expect(namers).toContain(MIDDLEWARE);
  });

  it("names no surface outside the writer, the middleware and the allow-list", () => {
    const others = namers.filter((path) => path !== WRITER && path !== MIDDLEWARE);

    expect(others).toEqual(Object.keys(ALLOWED_NAMERS).sort());
    for (const reason of Object.values(ALLOWED_NAMERS)) {
      // The reason is the entry. One that says nothing is a name nobody argued for.
      expect(reason.trim().length).toBeGreaterThan(0);
    }
  });

  it("is never assigned to an identity", () => {
    // An assignment to req.user, req.seller, req.admin or req.role, in any shape
    // a future author is likely to reach for: req.user = ..., (req as any).user =
    // ..., and the bracket form (req as any)["user"] = ...
    const assigns =
      /\.(?:user|seller|admin|role)\s*=(?!=)|\[\s*["'`](?:user|seller|admin|role)["'`]\s*\]\s*=(?!=)/;
    const assigning = files
      .filter((path) => read(path).split("\n").some((line) => assigns.test(line)))
      .map(rel)
      .sort();

    // Named, so a new writer of an identity field is noticed rather than absorbed:
    // the two session middlewares, and the refresh handler, which records the role
    // of the session it has just issued.
    expect(assigning).toEqual([
      "apps/auth-service/src/controllers/auth/user-auth.ts",
      "packages/middleware/authorizeRoles.ts",
      "packages/middleware/isAuthenticated.ts",
    ]);
    // And none of them may read the header: that is the invariant, whatever the
    // list above grows to.
    expect(
      assigning.filter((path) => HEADER.test(read(join(__dirname, "../..", path)))),
    ).toEqual([]);
  });
});
