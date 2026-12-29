// The seller's uncollected-cash close asks for the password, driven on the real router.
//
// `POST /seller/close-uncollected-cod/:orderId` closes a delivered cash order whose cash never
// came. The cash the courier was supposed to bring is the shop's earning, so the close writes off
// money the shop is owed - a write in the seller's own favour, and the seller is the person
// asserting the fact that does it. The route carried the session, the role, CSRF and two limiters
// and no password re-entry, while the payout routes and the delivery step that earns the money
// carry one (packages/middleware/requireRecentReauth.ts). The admin door on the same handler
// carries requireRecentAdminMfa.
//
// tests/unit/seller-money-reauth-routes.spec.ts reads the route table, and a route table is a
// string: it stays green on a guard that is registered and never runs. So this file mounts the
// real order router with the real role guard, the real CSRF check, the real limiters and the real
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
// This door is registered on isAuthenticatedFresh, so both session middlewares answer.
const session = (req: any, _res: any, next: any) => {
  req.role = "seller";
  req.user = { id: "seller-1", role: "seller" };
  req.seller = { id: "seller-1" };
  return next();
};
jest.mock("@packages/middleware/isAuthenticated", () => ({ __esModule: true, default: session }));
jest.mock("@packages/middleware/isAuthenticatedFresh", () => ({ __esModule: true, default: session }));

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

const call = () =>
  fetch(`${base}/order/api/seller/close-uncollected-cod/order-1`, {
    method: "POST",
    // The session cookie and its CSRF token come from the helper, so the CSRF guard sees the
    // pair a browser sends. The reason is the handler's own requirement, not the guard's.
    headers: { "content-type": "application/json", ...seller.headers },
    body: JSON.stringify({ reason: "The courier never brought the cash." }),
  });

describe("the seller's uncollected-cash close", () => {
  it("refuses a password-only session before the handler, in this route's own words", async () => {
    const res = await call();
    const body: any = await res.json();

    // 403 with the code the seller screen acts on by asking for the password, not 401: the
    // session is valid and the caller is the shop's seller.
    expect(res.status).toBe(403);
    expect(body.code).toBe("REAUTH_REQUIRED");
    // The sentence names the action in front of the seller, not a destination change.
    expect(body.message).toContain("closing an order as never collected");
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
    expect(mockHandlerCalls).toEqual(["POST /order/api/seller/close-uncollected-cod/order-1"]);
  });
});
