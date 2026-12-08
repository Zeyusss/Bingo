// The seller routes that move money ask for a password re-entry, and this file is what says
// so in two ways: the route table is read, so a new money route cannot be added without the
// guard, and the guard itself is driven, so its refusal is shown rather than assumed.
//
// The withdrawal request is the newest of the three. The pull request's body claimed the
// route carried re-authentication and it did not: it had the session, the role, the limiter
// and CSRF, and a stolen session could turn a balance into a payout to a wallet it chose.
import fs from "fs";
import path from "path";

jest.mock("@packages/libs/auth/recent-reauth", () => ({
  __esModule: true,
  RECENT_AUTH_TTL_SECONDS: 15 * 60,
  sessionFromRefreshToken: jest.fn(() => ({ role: "seller", id: "seller_1", jti: "jti_1" })),
  recordRecentAuth: jest.fn(),
  recentAuthAt: jest.fn(),
}));

import { recentAuthAt } from "@packages/libs/auth/recent-reauth";
import { REFRESH_COOKIE_BY_ROLE } from "@packages/libs/auth/cookie-options";
import { requireRecentReauth } from "@packages/middleware/requireRecentReauth";

const ROOT = path.resolve(__dirname, "../..");
const ROUTE_FILE = "apps/order-service/src/routes/order.routes.ts";

type Route = { where: string; method: string; chain: string };

const routesIn = (file: string): Route[] => {
  const text = fs.readFileSync(path.join(ROOT, file), "utf8");
  const out: Route[] = [];
  const pattern = /router\s*\.\s*(get|post|put|patch|delete)\s*\(/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text))) {
    const end = text.indexOf(");", match.index);
    const chain = text.slice(match.index, end === -1 ? undefined : end);
    const line = text.slice(0, match.index).split("\n").length;
    out.push({ where: `${file}:${line}`, method: match[1].toUpperCase(), chain });
  }
  return out;
};

const routes = routesIn(ROUTE_FILE);
// The seller routes whose subject is the money itself: where it is paid to, and asking for
// it. sellerCsrf alone is not the selector - two other seller writes carry it and move no
// money (answering a help request, moving a delivery's status).
const MONEY_PATHS = ["/seller/payout-destinations", "/seller/withdrawals"];
const sellerMoneyWrites = routes.filter(
  (route) =>
    ["POST", "PUT", "PATCH", "DELETE"].includes(route.method) &&
    MONEY_PATHS.some((path) => route.chain.includes(`"${path}`)),
);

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

const request = () => ({
  seller: { id: "seller_1" },
  cookies: { [REFRESH_COOKIE_BY_ROLE.seller]: "refresh-token" },
});

beforeEach(() => jest.clearAllMocks());

describe("the seller money routes carry a re-authentication guard", () => {
  it("reads a route table big enough to police", () => {
    expect(routes.length).toBeGreaterThan(40);
    expect(sellerMoneyWrites.length).toBe(4);
  });

  it("puts requireRecentReauth on every one of them", () => {
    const missing = sellerMoneyWrites
      .filter((route) => !route.chain.includes("requireRecentReauth"))
      .map((route) => `${route.where} ${route.method}`);
    expect(missing).toEqual([]);
  });

  it("names the withdrawal routes among them, so the body's claim is the code's", () => {
    const withdrawal = sellerMoneyWrites.filter((route) => route.chain.includes("/seller/withdrawals"));
    // The request and its cancellation: both are the seller moving a claim on their money.
    expect(withdrawal).toHaveLength(2);
    for (const route of withdrawal) expect(route.chain).toContain("requireRecentReauth");
    const handlers = withdrawal.map((route) => route.chain).join("\n");
    expect(handlers).toContain("requestWithdrawal");
    expect(handlers).toContain("sellerCancelWithdrawal");
  });
});

describe("what the guard does", () => {
  it("refuses a session with no recent password check, with the code the screen acts on", async () => {
    (recentAuthAt as jest.Mock).mockResolvedValue(null);
    const res = response();
    const next = jest.fn();

    await requireRecentReauth(request(), res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(403);
    expect(res.body.code).toBe("REAUTH_REQUIRED");
  });

  it("lets a request through when the password was checked inside the window", async () => {
    (recentAuthAt as jest.Mock).mockResolvedValue(new Date(Date.now() - 60 * 1000));
    const res = response();
    const next = jest.fn();

    await requireRecentReauth(request(), res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(res.statusCode).toBe(0);
  });

  it("says it could not check rather than passing when the marker store is down", async () => {
    (recentAuthAt as jest.Mock).mockRejectedValue(new Error("redis down"));
    const res = response();
    const next = jest.fn();

    await requireRecentReauth(request(), res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(503);
    expect(res.body.code).toBe("REAUTH_UNAVAILABLE");
  });
});
