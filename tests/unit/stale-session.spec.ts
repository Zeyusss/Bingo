// A password change, a reset or a logout bumps the account's token version. A
// token issued before it is refused everywhere with a 401 the client can act on;
// a token issued after it passes.
import jwt from "jsonwebtoken";
const findUnique = jest.fn();
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: { users: { findUnique: (...a: any[]) => findUnique(...a) }, sellers: { findUnique: jest.fn() } },
}));
import isAuthenticatedFresh, { sessionIsStale } from "../../packages/middleware/isAuthenticatedFresh";
import isAuthenticated from "../../packages/middleware/isAuthenticated";
import { signAccessToken } from "../../apps/auth-service/src/utils/access-token";

process.env.ACCESS_TOKEN_SECRET = "test-secret";
const uid = "64b7f0f0f0f0f0f0f0f0f0f0";

const run = async (mw: any, token: string) => {
  const req: any = { headers: { authorization: `Bearer ${token}` }, cookies: {} };
  const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
  const next = jest.fn();
  await mw(req, res, next);
  return { req, res, next };
};

beforeEach(() => jest.clearAllMocks());

it("signs the token version into the access token (0 when the account has none)", () => {
  expect((jwt.verify(signAccessToken(uid, "user", 3), "test-secret") as any).tv).toBe(3);
  expect((jwt.verify(signAccessToken(uid, "user", null), "test-secret") as any).tv).toBe(0);
});

it("refuses a token from before the password change with a clear 401", async () => {
  findUnique.mockResolvedValue({ id: uid, role: "user", tokenVersion: 2 });
  const { res, next } = await run(isAuthenticatedFresh, signAccessToken(uid, "user", 1));
  expect(res.status).toHaveBeenCalledWith(401);
  expect(res.json.mock.calls[0][0].code).toBe("SESSION_STALE");
  expect(next).not.toHaveBeenCalled();
});

it("refuses an old token with no version once the account has been bumped", async () => {
  findUnique.mockResolvedValue({ id: uid, role: "user", tokenVersion: 1 });
  const old = jwt.sign({ id: uid, role: "user" }, "test-secret", { expiresIn: "15m" });
  const { res } = await run(isAuthenticatedFresh, old);
  expect(res.status).toHaveBeenCalledWith(401);
});

it("lets a fresh token through", async () => {
  findUnique.mockResolvedValue({ id: uid, role: "user", tokenVersion: 2 });
  const { res, next } = await run(isAuthenticatedFresh, signAccessToken(uid, "user", 2));
  expect(next).toHaveBeenCalledWith();
  expect(res.status).not.toHaveBeenCalled();
});

it("lets an account that was never bumped through, with or without a version claim", async () => {
  findUnique.mockResolvedValue({ id: uid, role: "user", tokenVersion: null });
  const old = jwt.sign({ id: uid, role: "user" }, "test-secret", { expiresIn: "15m" });
  expect((await run(isAuthenticatedFresh, old)).next).toHaveBeenCalledWith();
  expect((await run(isAuthenticatedFresh, signAccessToken(uid, "user", 0))).next).toHaveBeenCalledWith();
});

it("plain isAuthenticated refuses a stale token too, so logout ends the session everywhere", async () => {
  findUnique.mockResolvedValue({ id: uid, role: "user", tokenVersion: 2 });
  const { req, res, next } = await run(isAuthenticated, signAccessToken(uid, "user", 1));
  expect(res.status).toHaveBeenCalledWith(401);
  expect(res.json.mock.calls[0][0].code).toBe("SESSION_STALE");
  expect(next).not.toHaveBeenCalled();
  // A refused request carries no identity and no version for one, so there is
  // nothing left for the freshness check to find.
  expect(req.user).toBeUndefined();
  expect(req.tokenVersions).toEqual({});
  expect(sessionIsStale(req)).toBe(false);
});
