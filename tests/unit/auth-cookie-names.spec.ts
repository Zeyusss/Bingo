// The cookie a login writes and the cookie a role guard reads have to be the same
// name, and nothing in the types enforces it: the setter takes a string and the
// guard reads req.cookies. Rename one side and every role denial becomes a
// permanent 403 with nothing red, because a spec that fills the jar by hand uses
// the literal too.
//
// So this drives the real login handler and the real guard end to end - what login
// sets is what the guard sees - and then the negative half: a name the constant
// does not contain is not accepted, so a rename on either side fails here rather
// than in production.
jest.mock('@packages/libs/prisma', () => ({
  __esModule: true,
  default: {
    users: { findUnique: jest.fn(), findFirst: jest.fn(), findMany: jest.fn() },
    sellers: { findUnique: jest.fn(), findFirst: jest.fn(), findMany: jest.fn(), create: jest.fn(), updateMany: jest.fn() },
  },
}));
jest.mock('@packages/libs/redis', () => ({
  __esModule: true,
  default: {
    set: jest.fn(), get: jest.fn(), ttl: jest.fn(), del: jest.fn(),
    scan: jest.fn(async () => ['0', []]),
  },
}));
jest.mock('@packages/libs/auth/session-revocation', () => ({ markSessionsRevoked: jest.fn() }));
jest.mock('../../apps/auth-service/src/controllers/auth/shared', () => ({
  logger: { forRequest: () => ({ info: jest.fn(), debug: jest.fn(), error: jest.fn(), authSuccess: jest.fn(), performanceMetric: jest.fn() }) },
  stripe: {},
}));
jest.mock('../../apps/auth-service/src/utils/auth.helper', () => ({
  normalizePhone: (s: string) => s,
  phoneVariants: (s: string) => [s],
  validateRegistrationData: jest.fn(),
  verifyUserRegistrationOtp: jest.fn(),
  checkOtpRestrictions: jest.fn(),
  sendOtp: jest.fn(),
  trackOtpRequests: jest.fn(),
}));
jest.mock('../../apps/auth-service/src/utils/password-hash', () => ({
  hashPassword: jest.fn(),
  rehashPasswordOnLogin: jest.fn(),
  PASSWORD_HASH_COST: 10,
  passwordHashCost: () => 10,
}));
jest.mock('../../apps/auth-service/src/middleware/accountAttemptLimiter', () => ({
  clearAccountFailures: jest.fn(),
  recordAccountFailure: jest.fn(),
}));
jest.mock('@packages/mail', () => ({ sendEmail: jest.fn() }));

import prisma from '@packages/libs/prisma';
import redis from '@packages/libs/redis';
import bcrypt from 'bcryptjs';
import isAuthenticatedFresh from '@packages/middleware/isAuthenticatedFresh';
import { isSeller } from '@packages/middleware/authorizeRoles';
import { signAccessToken } from '../../apps/auth-service/src/utils/access-token';
import { loginSeller } from '../../apps/auth-service/src/controllers/auth/seller';
import { AUTH_COOKIE_NAMES, clearAuthCookies } from '../../apps/auth-service/src/utils/cookies/setCookie';

const db = prisma as any;
const PASSWORD = 'SomePassword123!';
const sellerRow = {
  id: 'seller-cookie-129',
  email: 'seller-cookie@example.test',
  password: bcrypt.hashSync(PASSWORD, 4),
  tokenVersion: 0,
};
const buyerRow = { id: 'buyer-cookie-129', role: 'user', tokenVersion: 0 };

const kv = new Map<string, string>();
const jar: Record<string, string> = {};

const makeRes = () => {
  const r: any = {};
  r.status = jest.fn().mockReturnValue(r);
  r.json = jest.fn().mockReturnValue(r);
  r.cookie = jest.fn((name: string, value: string) => { jar[name] = value; return r; });
  r.clearCookie = jest.fn((name: string) => { delete jar[name]; return r; });
  return r;
};

process.env.ACCESS_TOKEN_SECRET = 'cookie-names-access-secret';
process.env.REFRESH_TOKEN_SECRET = 'cookie-names-refresh-secret';

beforeEach(() => {
  jest.clearAllMocks();
  kv.clear();
  for (const name of Object.keys(jar)) delete jar[name];
  (redis.set as jest.Mock).mockImplementation(async (k: string, v: string) => kv.set(k, v));
  (redis.get as jest.Mock).mockImplementation(async (k: string) => kv.get(k));
  (redis.ttl as jest.Mock).mockResolvedValue(3600);
  db.sellers.findUnique.mockImplementation(async ({ where }: any) =>
    where.email === sellerRow.email || where.id === sellerRow.id ? sellerRow : null);
  db.users.findUnique.mockImplementation(async ({ where }: any) =>
    where.id === buyerRow.id ? buyerRow : null);
  // The login and registration lookups resolve the address with one case-insensitive read.
  db.users.findFirst.mockResolvedValue(null);
  db.sellers.findFirst.mockResolvedValue(null);
  db.users.findMany.mockImplementation(async ({ where }: any) =>
    (where?.email?.in ?? []).includes((buyerRow as any).email) ? [buyerRow] : []);
  db.sellers.findMany.mockImplementation(async ({ where }: any) =>
    (where?.email?.in ?? []).includes((sellerRow as any).email) ? [sellerRow] : []);
});

async function guardStatus(guard: any) {
  const req: any = { cookies: { ...jar }, headers: {} };
  const res = makeRes();
  const next = jest.fn();
  await isAuthenticatedFresh(req, res, next);
  expect(next).toHaveBeenCalledWith();
  const roleNext = jest.fn();
  guard(req, res, roleNext);
  return { status: roleNext.mock.calls[0]?.[0]?.statusCode ?? 200, req };
}

it('the guard sees the session the real login handler just set', async () => {
  const res = makeRes();
  const next = jest.fn();
  await loginSeller(
    { body: { email: sellerRow.email, password: PASSWORD }, cookies: {} } as any,
    res,
    next,
  );
  expect(next).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(200);

  // Everything the handler wrote is a name logout clears.
  // Row 297: the csrf cookie is written beside the refresh cookie, and it is the
  // one cookie that is readable by script.
  expect(Object.keys(jar).sort()).toEqual(
    ['seller_access_token', 'seller_csrf_token', 'seller_refresh_token'].sort(),
  );
  expect(jar['seller_csrf_token']).toBeTruthy();
  for (const name of Object.keys(jar)) expect(AUTH_COOKIE_NAMES).toContain(name);

  const { status, req } = await guardStatus(isSeller);
  expect(status).toBe(200);
  expect(req.seller?.id).toBe(sellerRow.id);
});

it('clears every cookie a login can set', async () => {
  const res = makeRes();
  await loginSeller(
    { body: { email: sellerRow.email, password: PASSWORD }, cookies: {} } as any,
    res,
    jest.fn(),
  );
  expect(Object.keys(jar).length).toBeGreaterThan(0);

  clearAuthCookies(makeRes());
  expect(Object.keys(jar)).toEqual([]);
});

it('does not accept a cookie name the constant does not contain', async () => {
  // The rename case: a set site that spells the name itself. The guard reads only
  // the constant, so the session is invisible to it and the denial is permanent.
  jar.access_token = signAccessToken(buyerRow.id, 'user', 0);
  jar['seller_access_token_renamed'] = signAccessToken(sellerRow.id, 'seller', 0);

  const { status, req } = await guardStatus(isSeller);
  expect(req.seller).toBeUndefined();
  expect(status).toBe(403);
});
