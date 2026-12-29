// One confirmation unlocks one class of action, and the marker says which.
//
// Six seller routes ask for the password back. Four move where the money goes and two are order
// steps that move it, and a confirmation made for one of those is not an assertion about the
// other: a seller who proved the password to mark a parcel delivered did not agree to redirect
// their payouts, and the prompt they answered said only the first group existed. The marker is
// keyed by class now, the guard reads the class it was built with, and the carry across a
// refresh moves every class the list declares.
//
// Four things are asserted here that no other file can: a marker for the other class is not a
// pass; a marker written before the split is not read at all, even while it is still inside its
// window; the carry moves a key for every class the list declares; and it writes one key per
// class rather than one key for all of them.
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), set: jest.fn(), ttl: jest.fn(), del: jest.fn() },
}));

import path from "path";
import jwt from "jsonwebtoken";
import redis from "@packages/libs/redis";
import {
  REAUTH_SCOPES,
  RECENT_AUTH_TTL_SECONDS,
  carrySessionMarkers,
  recordRecentAuth,
} from "@packages/libs/auth/recent-reauth";
import {
  requireRecentReauth,
  requireRecentReauthSaying,
} from "@packages/middleware/requireRecentReauth";
import { routesIn } from "../helpers/route-table";

const SECRET = "test-refresh-secret";
const redisGet = redis.get as jest.Mock;
const redisSet = redis.set as jest.Mock;
const redisTtl = redis.ttl as jest.Mock;

const store = new Map<string, { value: string; ttl: number }>();

const response = () => {
  const res: any = { statusCode: 0, body: null };
  res.status = (code: number) => {
    res.statusCode = code;
    return res;
  };
  res.json = (body: any) => {
    res.body = body;
    return res;
  };
  return res;
};

const refreshToken = (payload: Record<string, unknown>) =>
  jwt.sign({ tv: 0, ...payload }, SECRET);

const request = (jti = "j1") => ({
  seller: { id: "seller_1" },
  cookies: {
    seller_refresh_token: refreshToken({ id: "seller_1", role: "seller", jti }),
  },
});

beforeEach(() => {
  process.env.REFRESH_TOKEN_SECRET = SECRET;
  store.clear();
  jest.clearAllMocks();
  redisSet.mockImplementation((key: string, value: string, _mode: string, ttl: number) => {
    store.set(key, { value, ttl });
    return Promise.resolve("OK");
  });
  redisGet.mockImplementation((key: string) => Promise.resolve(store.get(key)?.value ?? null));
  redisTtl.mockImplementation((key: string) => Promise.resolve(store.get(key)?.ttl ?? -2));
});

const at = new Date("2026-12-23T10:00:00Z");

it("does not let a confirmation for one class open a door of the other", async () => {
  // Now, not the fixed date below: the guard's window is real time.
  await recordRecentAuth({ role: "seller", id: "seller_1", jti: "j1" }, "payout_destination");

  // The delivery door: refused, and the refusal names the class it wants, which is what the
  // prompt answers with.
  const orderNext = jest.fn();
  const orderRes = response();
  await requireRecentReauthSaying("order_money", "Confirm your password before marking an order delivered.")(
    request(),
    orderRes,
    orderNext,
  );
  expect(orderNext).not.toHaveBeenCalled();
  expect(orderRes.statusCode).toBe(403);
  expect(orderRes.body.code).toBe("REAUTH_REQUIRED");
  expect(orderRes.body.scope).toBe("order_money");

  // The payout door: the same marker does open it.
  const payoutNext = jest.fn();
  const payoutRes = response();
  await requireRecentReauth("payout_destination")(request(), payoutRes, payoutNext);
  expect(payoutNext).toHaveBeenCalledTimes(1);
  expect(payoutRes.statusCode).toBe(0);
});

it("does not let a confirmation for the order steps open a payout door", async () => {
  await recordRecentAuth({ role: "seller", id: "seller_1", jti: "j1" }, "order_money");

  const payoutNext = jest.fn();
  const payoutRes = response();
  await requireRecentReauth("payout_destination")(request(), payoutRes, payoutNext);
  expect(payoutNext).not.toHaveBeenCalled();
  expect(payoutRes.statusCode).toBe(403);
  expect(payoutRes.body.scope).toBe("payout_destination");

  const orderNext = jest.fn();
  const orderRes = response();
  await requireRecentReauthSaying("order_money", "Confirm your password before marking an order delivered.")(
    request(),
    orderRes,
    orderNext,
  );
  expect(orderNext).toHaveBeenCalledTimes(1);
});

it("does not read a marker written before the split, however fresh it is", async () => {
  // The old shape, seeded with a value the old guard would have honoured: confirmed a minute ago,
  // with fourteen minutes of its window left. The freshness is the case. A stale value would give
  // the 403 for a reason that has nothing to do with the format - a guard that did read the legacy
  // key refuses an aged-out marker too - so the value has to be one the old code would have
  // accepted, and then the refusal can only be the format not being read.
  //
  // It is not migrated and not read because the confirmation it records was made against a prompt
  // that named the payout actions while the marker also unlocked the delivery step, so it does not
  // say which action the seller meant. It is left to expire and the seller is asked once more.
  store.set("recent-auth:seller:seller_1:j1", {
    value: new Date(Date.now() - 60 * 1000).toISOString(),
    ttl: 14 * 60,
  });

  const next = jest.fn();
  const res = response();
  await requireRecentReauth("payout_destination")(request(), res, next);

  expect(next).not.toHaveBeenCalled();
  expect(res.statusCode).toBe(403);
  // Asked for the password again, not told something else went wrong.
  expect(res.body.code).toBe("REAUTH_REQUIRED");
});

it("carries a marker for every class the list declares, and nothing that is not one", async () => {
  // A distinct life per class, so a carry that read the wrong key would show up as the wrong TTL
  // rather than as a pass.
  REAUTH_SCOPES.forEach((scope, index) => {
    store.set(`recent-auth:seller:seller_1:j1:${scope}`, {
      value: at.toISOString(),
      ttl: (index + 1) * 60,
    });
  });

  await carrySessionMarkers(
    { role: "seller", id: "seller_1", jti: "j1" },
    { role: "seller", id: "seller_1", jti: "j2" },
  );

  // The count is the list's, not a number written here: a class added to REAUTH_SCOPES without
  // the carry reaching it reds on the length, and one dropped from the carry reds on its own
  // missing key. This is the seam the split would otherwise introduce silently - a class whose
  // marker dies on the next refresh, so the seller is asked for the password seconds after
  // proving it.
  const carried = [...store.keys()].filter((key) => key.startsWith("recent-auth:seller:seller_1:j2:"));
  expect(carried).toHaveLength(REAUTH_SCOPES.length);
  REAUTH_SCOPES.forEach((scope, index) => {
    expect(store.get(`recent-auth:seller:seller_1:j2:${scope}`)).toEqual({
      value: at.toISOString(),
      ttl: (index + 1) * 60,
    });
  });
  // The carry writes the new key and leaves the old one to its own expiry: the retired id's key
  // is not extended.
  expect(store.get("recent-auth:seller:seller_1:j1:payout_destination")?.ttl).toBe(60);
});

it("writes one carried key per class, not one key for all of them", async () => {
  // The other half of the carry, as its own case. A carry that ignored the class would move both
  // markers to one name, and the length in the case above is not what catches that: the set of
  // names is. Read as the exact set, so a carry that wrote one key for two classes reds here even
  // when the count it left behind happens to be right.
  REAUTH_SCOPES.forEach((scope, index) => {
    store.set(`recent-auth:seller:seller_1:j1:${scope}`, {
      value: at.toISOString(),
      ttl: (index + 1) * 60,
    });
  });

  await carrySessionMarkers(
    { role: "seller", id: "seller_1", jti: "j1" },
    { role: "seller", id: "seller_1", jti: "j2" },
  );

  const carried = [...store.keys()]
    .filter((key) => key.startsWith("recent-auth:seller:seller_1:j2:"))
    .sort();
  expect(carried).toEqual(
    REAUTH_SCOPES.map((scope) => `recent-auth:seller:seller_1:j2:${scope}`).sort(),
  );
});

it("names a declared class on every seller money route, and the one that route is about", async () => {
  const ROOT = path.resolve(__dirname, "../..");
  const ROUTE_FILE = "apps/order-service/src/routes/order.routes.ts";
  const routes = routesIn(path.join(ROOT, ROUTE_FILE), ROUTE_FILE);
  const guarded = routes.filter((route) => /requireRecentReauth(Saying)?\(/.test(route.chain));
  expect(guarded).toHaveLength(6);

  // The order steps are the two routes that also carry their own sentence; the payout actions
  // are the four that refuse in the destination rules' words. A route labelled with the other
  // class would be a guard that asks for the wrong confirmation, so the class is read off the
  // route rather than assumed from the file's order.
  for (const route of guarded) {
    const match = route.chain.match(/requireRecentReauthSaying\(\s*"([a-z_]+)"/);
    const bare = route.chain.match(/requireRecentReauth\(\s*"([a-z_]+)"/);
    const scope = match?.[1] ?? bare?.[1];
    expect(REAUTH_SCOPES as readonly string[]).toContain(scope);
    const isOrderStep =
      route.chain.includes("/update-status/") ||
      route.chain.includes("/seller/close-uncollected-cod/");
    expect(scope).toBe(isOrderStep ? "order_money" : "payout_destination");
  }

  // The window the marker lives for is the one the screen promises, read from the same constant
  // the screen's sentence names.
  expect(RECENT_AUTH_TTL_SECONDS).toBe(15 * 60);
});
