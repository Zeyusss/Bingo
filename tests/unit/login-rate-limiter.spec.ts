jest.mock("@packages/libs/redis", () => ({ __esModule: true, default: require("./helpers/limiter-redis").mockRedis }));
// The login limiter was one bucket for every login route, keyed on IP alone, and
// successful logins counted. One shared IP (campus, office, mobile carrier NAT)
// therefore locked everyone out, admins included, after 10 attempts.
import express from "express";
import type { AddressInfo } from "net";
import { loginRateLimiter, otpRateLimiter } from "../../apps/auth-service/src/middleware/loginRateLimiter";

let server: any;
let base: string;
let loginOk = false;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  const handler = (_req: any, res: any) => res.status(loginOk ? 200 : 401).json({});
  // mounted under /api like the real auth router, so baseUrl is part of the key
  const router = express.Router();
  router.post("/login-user", loginRateLimiter, handler);
  router.post("/login-admin", loginRateLimiter, handler);
  router.post("/forget-password-user", otpRateLimiter, (_req, res) => res.status(200).json({}));
  app.use("/api", router);
  await new Promise<void>((r) => (server = app.listen(0, r)));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise((r) => server.close(r)));

const post = (path: string) => fetch(base + path, { method: "POST" }).then((r) => r.status);

describe("auth-service login limiter", () => {
  it("counts failed attempts per route, and one route does not lock another", async () => {
    loginOk = false;
    for (let i = 0; i < 10; i++) expect(await post("/api/login-user")).toBe(401);
    expect(await post("/api/login-user")).toBe(429);
    expect(await post("/api/login-admin")).toBe(401);
  });

  it("does not give a case or trailing-slash variant of a route a fresh bucket", async () => {
    loginOk = false;
    for (let i = 0; i < 10; i++) await post("/api/login-user");
    expect(await post("/api/login-user")).toBe(429);
    expect(await post("/api/LOGIN-USER")).toBe(429);
    expect(await post("/api/Login-User")).toBe(429);
    expect(await post("/api/login-user/")).toBe(429);
  });

  it("does not count successful logins", async () => {
    loginOk = true;
    for (let i = 0; i < 25; i++) expect(await post("/api/login-admin")).toBe(200);
  });

  it("counts every forgot-password request, successful or not", async () => {
    for (let i = 0; i < 10; i++) expect(await post("/api/forget-password-user")).toBe(200);
    expect(await post("/api/forget-password-user")).toBe(429);
  });
});
