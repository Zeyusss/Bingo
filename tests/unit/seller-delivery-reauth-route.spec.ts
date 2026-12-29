// The seller's delivery route asks for the password, driven on the real router.
//
// The last step of the delivery ladder is money: Delivered is what starts the shop's payout into
// the wallet (updateDeliveryStatus writes the earning row after its claim, dated by the shop's
// release delay), so the person the money moves to is the person asserting the parcel arrived.
// The four seller money routes carried requireRecentReauth and this route did not, which left a
// session minted by a password alone able to take an order from Ordered to Delivered - one step
// per call, three calls - and start the shop's payout.
//
// tests/unit/seller-money-reauth-routes.spec.ts reads the route table, and a route table is a
// string: it stays green on a guard that is registered and never runs. So this file mounts the
// real order router with the real role guard, the real CSRF check, the real limiter and the real
// re-authentication guard, doubles the handler, and sends the two states a seller session can be
// in. On the base commit the first case fails - the same password-only session reached the
// handler and answered 200 - which is what makes it able to fail.
const mockMarkers = new Map<string, string>();
jest.mock("@packages/libs/redis", () => {
  const store = mockMarkers;
  return {
    __esModule: true,
    default: {
      incr: jest.fn(async () => 1),
      pexpire: jest.fn(async () => 1),
      pttl: jest.fn(async () => 60_000),
      decr: jest.fn(async () => 0),
      del: jest.fn(async (...keys: any[]) => keys.flat().length),
      // The re-authentication marker: absent until a case writes one, which is the state a
      // session that has only presented a password is in.
      get: jest.fn(async (key: string) => store.get(String(key)) ?? null),
      set: jest.fn(async (key: string, value: string) => {
        store.set(String(key), String(value));
        return "OK";
      }),
    },
  };
});
jest.mock("@packages/libs/logs/structured-logger", () => ({
  __esModule: true,
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));
jest.mock("@packages/middleware/closed-account-order-reads", () => ({
  __esModule: true,
  allowClosedAccountOrderReads: (_req: any, _res: any, next: any) => next(),
}));
// The session layer is doubled because it is the only thing that can hand the route a seller
// identity, and nothing else about it is faked: the cookie is a real signed refresh token, and
// the role guard, the CSRF check and the re-authentication guard downstream are the real ones.
jest.mock("@packages/middleware/isAuthenticated", () => ({
  __esModule: true,
  default: (req: any, _res: any, next: any) => {
    req.role = "seller";
    req.user = { id: "seller-1", role: "seller" };
    req.seller = { id: "seller-1" };
    return next();
  },
}));
jest.mock("@packages/middleware/isAuthenticatedFresh", () => ({
  __esModule: true,
  default: (_req: any, _res: any, next: any) => next(),
}));

const mockHandlerCalls: string[] = [];
jest.mock("../../apps/order-service/src/controllers/order", () => {
  const handler = (req: any, res: any) => {
    mockHandlerCalls.push(`${req.method} ${req.originalUrl}`);
    res.status(200).json({ ok: true });
  };
  return new Proxy({}, { get: () => handler });
});

import express from "express";
import cookieParser from "cookie-parser";
import { once } from "events";
import router from "../../apps/order-service/src/routes/order.routes";
import { sessionFor } from "../helpers/csrf-session";

const seller = sessionFor("seller");
// The marker key recent-reauth derives from this session: role, account, and the refresh token's
// jti, which the helper mints as `<id>-jti`.
const MARKER = "recent-auth:seller:seller-1:seller-1-jti:order_money";

let server: any;
let base = "";

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use("/order/api", router);
  // The service's error handler, so a refusal arrives as the JSON the client reads.
  app.use((error: any, _req: any, res: any, _next: any) =>
    res.status(error?.statusCode ?? 500).json({ message: error?.message, code: error?.code }),
  );
  server = app.listen(0);
  await once(server, "listening");
  base = `http://127.0.0.1:${(server.address() as any).port}`;
});

afterAll(() => server?.close());

beforeEach(() => {
  jest.clearAllMocks();
  mockHandlerCalls.length = 0;
  mockMarkers.clear();
});

const call = (body: any = { deliveryStatus: "Delivered" }) =>
  fetch(`${base}/order/api/update-status/order-1`, {
    method: "PUT",
    // The session cookie and its CSRF token come from the helper, so the CSRF guard sees the
    // pair a browser sends.
    headers: { "content-type": "application/json", ...seller.headers },
    body: JSON.stringify(body),
  });

describe("the seller's delivery route", () => {
  it("refuses a password-only session before the handler, in this route's own words", async () => {
    const res = await call();
    const body: any = await res.json();

    // 403 with the code the seller screen acts on by asking for the password, not 401: the
    // session is valid and the caller is the shop's seller, so nothing here is a sign-in.
    expect(res.status).toBe(403);
    expect(body.code).toBe("REAUTH_REQUIRED");
    // The sentence names the action in front of the seller. The destination routes' sentence
    // would tell them they are changing where their money is sent, which this route does not do.
    expect(body.message).toContain("marking an order delivered");
    expect(body.message).not.toContain("where your money is sent");
    // The handler never ran: this is a refusal of the action, not a refusal after it.
    expect(mockHandlerCalls).toEqual([]);
  });

  it("refuses a marker older than the window", async () => {
    mockMarkers.set(MARKER, new Date(Date.now() - 16 * 60 * 1000).toISOString());

    const res = await call();

    expect(res.status).toBe(403);
    expect(mockHandlerCalls).toEqual([]);
  });

  it("lets a session that re-entered the password through to the handler", async () => {
    mockMarkers.set(MARKER, new Date(Date.now() - 60 * 1000).toISOString());

    const res = await call();

    // The refusals above are the gate, not a wall: the same request with the password
    // re-entered inside the window reaches the handler.
    expect(res.status).toBe(200);
    expect(mockHandlerCalls).toEqual(["PUT /order/api/update-status/order-1"]);
  });
});
