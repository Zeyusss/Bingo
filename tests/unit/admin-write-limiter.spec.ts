jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: require("./helpers/limiter-redis").mockRedis }));
jest.mock("@packages/libs/logs/structured-logger", () => ({ createLogger: () => ({ warning: jest.fn() }) }));
import express from "express";
import { readFileSync } from "fs";
import { join } from "path";
import { adminWriteKey, createAdminWriteLimiter } from "../../apps/admin-service/src/middleware/write-limiter";
import { clearCounts } from "./helpers/limiter-redis";

afterEach(clearCounts);
// This case carried the limiter's whole key before the rekey: the budget was per address,
// and this is what proved it. The budget is per admin account now, so what this case measures
// is the fallback - the key a request gets when it reaches the limiter with no account on it,
// which is the same address key the whole limiter used before. It is kept because that
// fallback is the behaviour an unauthenticated caller would meet, and it is not the main
// claim any more.
it("shares an address's write budget across replicas when there is no account to key on", async () => {
  const servers: any[] = [];
  const urls: string[] = [];
  try {
    for (let i = 0; i < 2; i++) {
      const app = express(); app.set("trust proxy", "loopback");
      app.post("/write", createAdminWriteLimiter(2), (_req, res) => res.status(204).end());
      const server = app.listen(0); servers.push(server);
      await new Promise<void>(r => server.once("listening", r));
      urls.push(`http://127.0.0.1:${(server.address() as any).port}/write`);
    }
    const post = (n: number, ip = "203.0.113.1") => fetch(urls[n], { method: "POST", headers: { "x-forwarded-for": ip } });
    expect((await post(0)).status).toBe(204);
    expect((await post(1)).status).toBe(204);
    const denied = await post(0);
    expect(denied.status).toBe(429);
    expect(await denied.json()).toMatchObject({ code: "rate_limited" });
    expect((await post(1, "198.51.100.2")).status).toBe(204);
  } finally { await Promise.all(servers.map(s => new Promise<void>(r => { s.closeAllConnections(); s.close(() => r()); }))); }
});
const withAdmin = (app: any) =>
  app.use((req: any, _res: any, next: any) => {
    const who = req.header("x-test-admin");
    if (who) req.user = { id: who };
    next();
  });

const serve = async (max: number) => {
  const app = express();
  app.set("trust proxy", "loopback");
  withAdmin(app);
  app.post("/write", createAdminWriteLimiter(max), (_req: any, res: any) => res.status(204).end());
  const server = app.listen(0);
  await new Promise<void>((r) => server.once("listening", r));
  return { server, url: `http://127.0.0.1:${(server.address() as any).port}/write` };
};

it("gives each admin account its own budget, even from one address", async () => {
  // The reason for the rekey: a forged page, or one busy operator, used to deny every admin
  // behind the same NAT for the rest of the minute. Two accounts on one address now have two
  // budgets, and the second one is untouched when the first is exhausted.
  const { server, url } = await serve(2);
  try {
    const post = (who: string, ip = "203.0.113.1") =>
      fetch(url, { method: "POST", headers: { "x-forwarded-for": ip, "x-test-admin": who } });
    expect((await post("alice")).status).toBe(204);
    expect((await post("alice")).status).toBe(204);
    expect((await post("alice")).status).toBe(429);
    expect((await post("bob")).status).toBe(204);
  } finally {
    await new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); });
  }
});

it("shares one admin's budget across addresses, because the account is the key", async () => {
  // The other direction: an admin who moves networks does not get a fresh allowance, and a
  // forged page on their own network cannot be outrun by changing address.
  const { server, url } = await serve(2);
  try {
    const post = (ip: string) =>
      fetch(url, { method: "POST", headers: { "x-forwarded-for": ip, "x-test-admin": "alice" } });
    expect((await post("203.0.113.1")).status).toBe(204);
    expect((await post("203.0.113.1")).status).toBe(204);
    expect((await post("198.51.100.9")).status).toBe(429);
  } finally {
    await new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); });
  }
});

it("names the account in the key, and falls back to the address only when there is none", () => {
  // A pure case for the key itself, so the shape is asserted rather than inferred from status
  // codes: an account key can never collide with an address key, and a request with no account
  // still gets a bounded bucket rather than a shared one named "undefined".
  const request = (extra: any) => ({ ip: "203.0.113.1", socket: {}, ...extra }) as any;

  expect(adminWriteKey(request({ user: { id: "acct-1" } }))).toBe("admin-acct-1");
  expect(adminWriteKey(request({ admin: { id: "acct-2" } }))).toBe("admin-acct-2");
  const anonymous = adminWriteKey(request({}));
  expect(anonymous).not.toContain("admin-");
  expect(anonymous).toContain("203.0.113.1");
});

it("keys the four buyer notification writes on the buyer, not on an admin and not on the address", () => {
  // The four chains that carry this limiter without isAdmin. The decision recorded in the
  // limiter's own comment is that they stay keyed on the actor, who on these routes is the
  // customer - so this case pins both halves: the chains really are buyer-actor routes (no
  // isAdmin, userCsrf present), and the key such a request gets is the buyer's account rather
  // than an address that a carrier NAT would share.
  const source = readFileSync(
    join(__dirname, "../../apps/admin-service/src/routes/admin.routes.ts"),
    "utf8",
  );
  const buyerWrites = source.match(/router\.(?:post|put|patch|delete)\(\s*"\/user-notifications[\s\S]*?\);/g) || [];

  expect(buyerWrites).toHaveLength(4);
  for (const route of buyerWrites) {
    expect(route).toContain("adminWriteLimiter");
    expect(route).toContain("userCsrf");
    expect(route).not.toContain("isAdmin");
  }
  expect(adminWriteKey({ ip: "203.0.113.1", socket: {}, user: { id: "buyer-9" } } as any)).toBe(
    "admin-buyer-9",
  );
});

it("mounts the write limiter after authorization on every real write registration", () => {
  const source = readFileSync(join(__dirname, "../../apps/admin-service/src/routes/admin.routes.ts"), "utf8");
  const writes = source.match(/router\.(?:post|put|patch|delete)\([\s\S]*?\);/g) || [];
  // 35 before the commission rate became a setting; the rate write is the 36th, the seller
  // verification repair is the 37th, the withdrawal minimum is the 38th, and the withdrawals switch
  // is the 39th - the third of the platform's own money settings, with the same fresh session,
  // CSRF, recent factor and limiter in its chain. The trust ladder's four numbers are the 40th and
  // one seller's own release hold is the 41st, both money settings on the same chain. Clearing one
  // payout destination's hold is the 42nd: a date write that shortens the window the destination-swap
  // defence exists for, so it carries the same chain.
  // The loop below is what checks each one, not this number: the number is a canary that a route
  // was added, and it is bumped with the route rather than discovered by a red main.
  // The 43rd is the payout destination hold's write: shortening that hold is what makes a takeover
  // pay out before the seller notices, so it carries the same fresh session, CSRF, recent factor and
  // limiter as the other money settings.
  // The 44th to 46th are delivery pricing: setting a zone's rate, seeding the zone table, and an
  // admin's own figure for one directed pair. Each one moves a number a buyer is charged, so each
  // carries the same chain - and the rate write is the one that can take money from a buyer who is
  // looking at a stale total.
  //
  // The 47th to 50th are the zone list itself: creating a zone, editing its coverage or its fallback
  // flag, deleting it, and moving it in the order that decides which zone prices an address. Each of
  // those changes what a checkout costs as surely as a rate does - a zone that moves above another
  // takes its addresses and its price with it - so each carries the same chain. The rate write
  // replaced the old price write one for one, which is why the count moved by four rather than five.
  expect(writes.length).toBe(50);
  for (const route of writes) {
    expect(route).toContain("adminWriteLimiter");
    const roleAt = Math.max(route.indexOf("isAdmin,"), route.indexOf("hasUserAccount,"));
    expect(roleAt).toBeGreaterThan(-1);
    expect(route.indexOf("adminWriteLimiter")).toBeGreaterThan(roleAt);
  }
  const reads = source.match(/router\.get\([\s\S]*?\);/g) || [];
  for (const route of reads) expect(route).not.toContain("adminWriteLimiter");
});
