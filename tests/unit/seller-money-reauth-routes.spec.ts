// The seller routes that move money ask for a password re-entry, and this file is what says
// so in two ways: the route table is read, so a new money route cannot be added without the
// guard, and the guard itself is driven, so its refusal is shown rather than assumed.
//
// The withdrawal request is the newest of the three. The pull request's body claimed the
// route carried re-authentication and it did not: it had the session, the role, the limiter
// and CSRF, and a stolen session could turn a balance into a payout to a wallet it chose.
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
import { missingGuardReport, routesIn } from "../helpers/route-table";

const ROOT = path.resolve(__dirname, "../..");
const ROUTE_FILE = "apps/order-service/src/routes/order.routes.ts";

// The reader is shared (tests/helpers/route-table.ts) because each route has to be bounded at its
// own end: a chain containing a call of its own - the delivery step's sentence-taking guard, the
// limiters - puts a `);` before the route's real close, and slicing to the first one ran the slice
// into the next registration. A route that lost its guard then read as carrying the neighbour's,
// which is a case that cannot fail.
const routes = routesIn(path.join(ROOT, ROUTE_FILE), ROUTE_FILE);
// The seller routes whose subject is the money itself: where it is paid to, asking for it, and
// the delivery step that starts it. sellerCsrf alone is not the selector - another seller write
// carries it and moves no money (answering a help request). Moving a delivery's status is on the
// list because its last step, Delivered, is what starts the shop's payout into the wallet: the
// route was the one seller door onto that transition without this guard.
const MONEY_PATHS = [
  "/seller/payout-destinations",
  "/seller/withdrawals",
  "/update-status/",
  "/seller/close-uncollected-cod/",
];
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
    expect(sellerMoneyWrites.length).toBe(6);
  });

  it("puts requireRecentReauth on every one of them", () => {
    // Matched as a handle, not as a substring: `chain.includes("requireRecentReauth")` also
    // matched `requireRecentReauthSaying("...")`, which is a different guard, so a route that
    // swapped one for the other read as carrying both. The report names the route and the
    // handle it does carry, so the red says what is missing rather than only that a list is not
    // empty.
    expect(
      missingGuardReport(sellerMoneyWrites, "requireRecentReauth", ["requireRecentReauthSaying"]),
    ).toBe("every route carries requireRecentReauth");
  });

  it("names the delivery step among them, because Delivered starts the payout", () => {
    const delivery = sellerMoneyWrites.filter((route) => route.chain.includes("/update-status/"));
    expect(delivery).toHaveLength(1);
    // The route refuses in its own words (requireRecentReauthSaying), which is why the match is
    // the guard's name rather than an exact identifier.
    expect(delivery[0].chain).toContain("requireRecentReauth");
    expect(delivery[0].chain).toContain("updateDeliveryStatus");
  });

  it("names the uncollected-cash close among them, because it writes off money the shop owes", () => {
    const close = sellerMoneyWrites.filter((route) => route.chain.includes("/seller/close-uncollected-cod/"));
    expect(close).toHaveLength(1);
    expect(close[0].chain).toContain("requireRecentReauth");
    expect(close[0].chain).toContain("closeUncollectedCodOrder");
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

    await requireRecentReauth("payout_destination")(request(), res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(403);
    expect(res.body.code).toBe("REAUTH_REQUIRED");
  });

  it("lets a request through when the password was checked inside the window", async () => {
    (recentAuthAt as jest.Mock).mockResolvedValue(new Date(Date.now() - 60 * 1000));
    const res = response();
    const next = jest.fn();

    await requireRecentReauth("payout_destination")(request(), res, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(res.statusCode).toBe(0);
  });

  it("says it could not check rather than passing when the marker store is down", async () => {
    (recentAuthAt as jest.Mock).mockRejectedValue(new Error("redis down"));
    const res = response();
    const next = jest.fn();

    await requireRecentReauth("payout_destination")(request(), res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(503);
    expect(res.body.code).toBe("REAUTH_UNAVAILABLE");
  });
});
