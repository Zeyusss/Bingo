// Row 1850. Every 429 in the seller app toasted a generic "Server is busy"
// without reading the body, so a route's precise refusal arrived with a false
// sentence under it: the seller was told the platform was struggling when the
// platform had just answered "you have tried to withdraw ten times this hour".
//
// This file takes the body from the route itself rather than typing the sentence
// in: the real order-service router is booted with redis mocked, the withdrawal
// write is driven past its allowance, and the 429 it answers with is handed to
// the seller client's real response interceptor. What is counted is the toasts.
//
// The second half is the case the generic lines exist for: a 429 whose body
// carries no sentence still says something. The escalating counter behind those
// lines is row 1851 and is untouched here, so the assertion accepts whichever of
// the three the count is on.
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: {
    incr: jest.fn(),
    pexpire: jest.fn(),
    pttl: jest.fn(),
    decr: jest.fn(),
    del: jest.fn(),
  },
}));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));
jest.mock("@packages/middleware/isAuthenticatedFresh", () => ({
  __esModule: true,
  default: (req: any, _res: any, next: any) => {
    req.user = { id: "seller-1" };
    req.seller = { id: "seller-1" };
    next();
  },
}));
jest.mock("@packages/middleware/isAuthenticated", () => ({
  __esModule: true,
  default: (req: any, _res: any, next: any) => {
    req.user = { id: "seller-1" };
    req.seller = { id: "seller-1" };
    next();
  },
}));
jest.mock("@packages/middleware/authorizeRoles", () => ({
  __esModule: true,
  isAdmin: (_req: any, _res: any, next: any) => next(),
  isSeller: (_req: any, _res: any, next: any) => next(),
  hasUserAccount: (_req: any, _res: any, next: any) => next(),
}));
// The limiter answers before the controller runs.
jest.mock("../../apps/order-service/src/controllers/order", () => {
  const handler = (_req: any, res: any) => res.status(200).json({ ok: true });
  return new Proxy({}, { get: () => handler });
});

import express from "express";
import cookieParser from "cookie-parser";
import { once } from "events";
import redis from "@packages/libs/redis";
import router from "../../apps/order-service/src/routes/order.routes";
import { sessionFor } from "../helpers/csrf-session";
import sellerClient, { setToastFunction } from "../../apps/seller-ui/src/utils/axiosInstance";

const r = redis as any;

const GENERIC = [
  "Server is busy. Please wait a moment...",
  "High traffic detected. Please wait...",
  "System overloaded. Please wait a moment...",
];

const toasts: Array<{ message: string; type: string }> = [];
setToastFunction(((message: string, type: "success" | "error" | "loading") => {
  toasts.push({ message, type });
}) as any);

const rejected = (sellerClient as any).interceptors.response.handlers[0].rejected;

// The shape axios hands the interceptor for an answered request.
const answer = (status: number, body: unknown) => {
  const error: any = new Error(`${status}`);
  error.config = { url: "/order/seller/withdrawals", method: "post", headers: {}, metadata: {} };
  error.response = { status, data: body, headers: {} };
  return error;
};

const app = express();
app.use(express.json());
app.use(cookieParser());
app.use("/order", router);

let server: any;
let base = "";

beforeAll(async () => {
  server = app.listen(0);
  await once(server, "listening");
  base = `http://127.0.0.1:${server.address().port}`;
});

afterAll(() => {
  server?.close();
});

beforeEach(() => {
  jest.clearAllMocks();
  toasts.length = 0;
  r.incr.mockResolvedValue(1);
  r.pexpire.mockResolvedValue(1);
  r.pttl.mockResolvedValue(60_000);
});

const askToWithdraw = () =>
  fetch(`${base}/order/seller/withdrawals`, {
    method: "POST",
    headers: { ...sessionFor("seller").headers, "content-type": "application/json" },
    body: JSON.stringify({ amountMinor: 50_000, methodId: "pm_1", idempotencyKey: "k1" }),
  });

describe("the 429 toast", () => {
  it("shows the route's own refusal, and nothing beside it", async () => {
    r.incr.mockResolvedValue(11);
    const res = await askToWithdraw();
    expect(res.status).toBe(429);
    const body = await res.json();
    // The route's sentence, taken from the route rather than typed in here.
    expect(body.message).toBe(
      "You have tried to withdraw ten times this hour. Wait an hour before trying again.",
    );

    await expect(rejected(answer(429, body))).rejects.toBeTruthy();

    expect(toasts).toHaveLength(1);
    expect(toasts[0].message).toBe(body.message);
    // A refusal the seller has to act on, not a wait spinner.
    expect(toasts[0].type).toBe("error");
    expect(GENERIC).not.toContain(toasts[0].message);
  });

  it("still says something when the body carries no sentence", async () => {
    await expect(rejected(answer(429, { success: false, retryAfter: 60 }))).rejects.toBeTruthy();

    expect(toasts).toHaveLength(1);
    expect(GENERIC).toContain(toasts[0].message);
  });

  it("treats a blank message as no sentence", async () => {
    await expect(rejected(answer(429, { message: "   " }))).rejects.toBeTruthy();

    expect(toasts).toHaveLength(1);
    expect(GENERIC).toContain(toasts[0].message);
  });
});
