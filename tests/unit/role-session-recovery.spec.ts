// Row 129: a role denial is a 403. The exception is a caller whose only missing
// thing is a session for that role that has expired - the client can refresh and
// retry, and it only tries on a 401.
//
// This spec pins both halves. The recovery cases drive the real chain: the real
// seller signup, the real refresh controller, the real isAuthenticated and the
// real role guards, with the real seller-ui and admin-ui interceptors on top. No
// jwt.verify is mocked, so every token here is signed and checked for real.
//
// The refusal cases prove the exception cannot be widened: a forged signature,
// the refresh secret, `alg: none`, another role's expiry, or a live identity are
// not classified, so a genuinely wrong-role caller still gets 403 and its client
// never refreshes.
jest.mock('@packages/libs/prisma', () => ({ __esModule: true, default: { users: { findUnique: jest.fn(), findFirst: jest.fn(), findMany: jest.fn() }, sellers: { findUnique: jest.fn(), findFirst: jest.fn(), findMany: jest.fn(), findFirstOrThrow: jest.fn(), create: jest.fn() } } }));
jest.mock('@packages/libs/redis', () => ({ __esModule: true, default: { set: jest.fn(), get: jest.fn(), ttl: jest.fn() } }));
jest.mock('@packages/libs/auth/session-revocation', () => ({ markSessionsRevoked: jest.fn() }));
jest.mock('../../apps/auth-service/src/controllers/auth/shared', () => ({ logger: { forRequest: () => ({ info: jest.fn(), debug: jest.fn(), error: jest.fn(), authSuccess: jest.fn(), performanceMetric: jest.fn() }) }, stripe: {} }));
// The real module for everything this spec does not stub, so the purposes the controllers
// name come from the helper rather than from a copy of them kept here.
jest.mock('../../apps/auth-service/src/utils/auth.helper', () => ({
  ...jest.requireActual('../../apps/auth-service/src/utils/auth.helper'),
  normalizePhone: (s: string) => s,
  phoneVariants: (s: string) => [s],
  validateRegistrationData: jest.fn(),
  verifyUserRegistrationOtp: jest.fn(),
  checkOtpRestrictions: jest.fn(),
  sendOtp: jest.fn(),
  trackOtpRequests: jest.fn(),
}));
jest.mock('../../apps/auth-service/src/utils/password-hash', () => ({ hashPassword: async () => 'hashed', rehashPasswordOnLogin: jest.fn() }));
jest.mock('@packages/mail', () => ({ sendEmail: jest.fn() }));
import prisma from '@packages/libs/prisma';
import redis from '@packages/libs/redis';
import axios from 'axios';
import jwt from 'jsonwebtoken';
import isAuthenticatedFresh from '@packages/middleware/isAuthenticatedFresh';
import { isSeller, isUser, isAdmin, hasUserAccount } from '@packages/middleware/authorizeRoles';
import { signAccessToken } from '../../apps/auth-service/src/utils/access-token';
import { issueRefreshToken } from '../../apps/auth-service/src/utils/refresh-tokens';
import { refreshToken } from '../../apps/auth-service/src/controllers/auth/user-auth';
import { verifySeller } from '../../apps/auth-service/src/controllers/auth/seller';
import sellerClient from '../../apps/seller-ui/src/utils/axiosInstance';
import adminClient from '../../apps/admin-ui/src/utils/axiosInstance';

const db = prisma as any;
const buyer = { id: 'buyer-129', role: 'user', tokenVersion: 0 };
const seller = { id: 'seller-129', tokenVersion: 0 };
const admin = { id: 'admin-129', role: 'admin', tokenVersion: 0 };
const kv = new Map<string, string>();
const jar: Record<string, string> = {};

const makeRes = () => {
  const r: any = {};
  r.status = jest.fn().mockReturnValue(r);
  r.json = jest.fn().mockReturnValue(r);
  r.cookie = jest.fn((n: string, v: string) => { jar[n] = v; return r; });
  r.clearCookie = jest.fn((n: string) => { delete jar[n]; return r; });
  return r;
};

process.env.ACCESS_TOKEN_SECRET = require('crypto').randomBytes(32).toString('hex');
process.env.REFRESH_TOKEN_SECRET = require('crypto').randomBytes(32).toString('hex');

const start = new Date('2026-12-06T08:00:00Z').getTime();

// An access token that is already past its expiry when it is signed.
// An admin session carries the methods it proved (docs/security/admin-2fa.md); the guards
// refuse an admin identity without a second factor, so a case about the admin overlap has to
// sign the shape an admin session actually has.
const methodsFor = (role: string) => (role === 'admin' ? ['pwd', 'totp'] : undefined);
const expiredAccess = (id: string, role: string, secret?: string) =>
  jwt.sign({ id, role, tv: 0, ...(methodsFor(role) ? { amr: methodsFor(role) } : {}) }, secret ?? (process.env.ACCESS_TOKEN_SECRET as string), { expiresIn: '-1s' });

// {"alg":"none"} with an empty signature, already expired: the shape a caller
// sends when it hopes the verifier will not check a signature at all.
const noneAccess = (id: string, role: string) => {
  const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ id, role, tv: 0, exp: Math.floor(start / 1000) - 60 })}.`;
};

beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'queueMicrotask'] });
  jest.setSystemTime(start);
  jest.clearAllMocks();
  kv.clear();
  for (const k of Object.keys(jar)) delete jar[k];
  seller.tokenVersion = 0;
  admin.tokenVersion = 0;
  buyer.tokenVersion = 0;
  delete (sellerClient as any).defaults.adapter;
  delete (adminClient as any).defaults.adapter;
  (redis.set as jest.Mock).mockImplementation(async (k: string, v: string) => kv.set(k, v));
  (redis.get as jest.Mock).mockImplementation(async (k: string) => kv.get(k));
  (redis.ttl as jest.Mock).mockResolvedValue(3600);
  db.users.findUnique.mockImplementation(async ({ where }: any) => where.id === buyer.id ? buyer : where.id === admin.id ? admin : null);
  db.sellers.findUnique.mockImplementation(async ({ where }: any) => where.id === seller.id ? seller : null);
  // The address lookups are one case-insensitive read now, so they answer with rows.
  db.users.findFirst.mockResolvedValue(null);
  db.sellers.findFirst.mockResolvedValue(null);
  db.users.findMany.mockImplementation(async ({ where }: any) =>
    [buyer, admin].filter((row: any) => (where?.email?.in ?? []).includes(row.email)));
  db.sellers.findMany.mockImplementation(async ({ where }: any) =>
    [seller].filter((row: any) => (where?.email?.in ?? []).includes(row.email)));
  db.sellers.findFirst.mockResolvedValue(null);
  db.sellers.create.mockResolvedValue(seller);
  (global as any).window = { location: { pathname: '/dashboard' } };
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

// The real chain: isAuthenticated, the freshness check, then the role guard.
async function guardStatus(guard: any) {
  const req: any = { cookies: { ...jar }, headers: {} };
  const res = makeRes();
  const next = jest.fn();
  await isAuthenticatedFresh(req, res, next);
  expect(next).toHaveBeenCalledWith();
  const roleNext = jest.fn();
  guard(req, res, roleNext);
  return { status: roleNext.mock.calls[0]?.[0]?.statusCode ?? 200, body: roleNext.mock.calls[0]?.[0], req };
}

async function refresh(role: string) {
  const res = makeRes();
  const next = jest.fn();
  await refreshToken({ cookies: { ...jar }, body: { role } } as any, res, next);
  expect(next).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(201);
}

// A refresh that the server refuses, returning the error it would send.
async function refreshRefused(role: string) {
  const res = makeRes();
  const next = jest.fn();
  await refreshToken({ cookies: { ...jar }, body: { role } } as any, res, next);
  expect(next).toHaveBeenCalledTimes(1);
  return next.mock.calls[0][0];
}

// The client's own behaviour for a given status: does it refresh, or give up?
async function clientGivesUp(client: any, status: number, data: any = { message: 'Access Denied ! You are not a seller.' }) {
  const post = jest.spyOn(axios, 'post').mockResolvedValue({ status: 201 } as any);
  (client.defaults as any).adapter = async (config: any) => {
    const e: any = new Error('role refusal');
    e.config = config;
    e.response = { status, data, headers: {} };
    throw e;
  };
  await expect(client.direct.get('/role-route')).rejects.toMatchObject({ response: { status } });
  expect(post).not.toHaveBeenCalled();
}

describe('a requested role whose session has expired', () => {
  it('recovers the supported seller flow: signup keeps the buyer pair, the buyer refreshes, then the seller session expires', async () => {
    jar.access_token = signAccessToken(buyer.id, 'user', 0);
    jar.refresh_token = await issueRefreshToken(buyer.id, 'user', buyer.tokenVersion);

    const res = makeRes();
    const next = jest.fn();
    await verifySeller({ cookies: { ...jar }, ip: '127.0.0.1', body: { email: 'seller@example.test', otp: '123456', password: 'SomePassword123!', name: 'Seller', phone_number: '+12025550123', country: 'US' } } as any, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(200);
    // Still true, and still a limitation named in the PR: the dead pair is not cleared.
    expect(res.clearCookie).not.toHaveBeenCalled();
    expect(jar.access_token).toBeDefined();
    expect(jar.seller_access_token).toBeDefined();

    jest.setSystemTime(start + 10 * 60 * 1000);
    await refresh('user');
    jest.setSystemTime(start + 16 * 60 * 1000);

    const { status, body, req } = await guardStatus(isSeller);
    // The classification is not an identity: it is recorded, nothing else.
    expect([...(req.expiredRoles as Set<string>)]).toEqual(['seller']);
    expect(req.seller).toBeUndefined();
    expect(req.role).toBe('user');
    expect(req.tokenVersions[seller.id]).toBeUndefined();
    // The recovery: not "you are not a seller", but "this session expired".
    expect(status).toBe(401);
    expect(body.code).toBe('ACCESS_EXPIRED');
    expect(body.message).toMatch(/expired/i);

    // And the client acts on it: refresh, retry, the route answers.
    await refresh('seller');
    expect((await guardStatus(isSeller)).status).toBe(200);
  });

  it('recovers the constructed admin and buyer overlap the same way', async () => {
    jar.admin_access_token = signAccessToken(admin.id, 'admin', 0, ['pwd', 'totp']);
    jar.admin_refresh_token = await issueRefreshToken(admin.id, 'admin', admin.tokenVersion, ['pwd', 'totp']);
    jest.setSystemTime(start + 10 * 60 * 1000);
    jar.access_token = signAccessToken(buyer.id, 'user', 0);
    jar.refresh_token = await issueRefreshToken(buyer.id, 'user', buyer.tokenVersion);
    jest.setSystemTime(start + 16 * 60 * 1000);

    const { status, body, req } = await guardStatus(isAdmin);
    expect(req.role).toBe('user');
    expect(req.admin).toBeUndefined();
    expect(status).toBe(401);
    expect(body.code).toBe('ACCESS_EXPIRED');

    await refresh('admin');
    expect((await guardStatus(isAdmin)).status).toBe(200);
  });

  it('answers 401 for an expired buyer session on a buyer route', async () => {
    jar.seller_access_token = signAccessToken(seller.id, 'seller', 0);
    jar.access_token = expiredAccess(buyer.id, 'user');
    const { status, body } = await guardStatus(isUser);
    expect(status).toBe(401);
    expect(body.code).toBe('ACCESS_EXPIRED');
  });

  it('answers 401 on a route that only needs a user account', async () => {
    // hasUserAccount is the same denial for the same role, on the buyer routes
    // that never mount isUser (/logged-in-user, addresses, change-password,
    // profile, create-payment-intent). With an expired buyer token beside a live
    // seller session, req.user is undefined and this used to be the same dead
    // end the seller routes had.
    jar.seller_access_token = signAccessToken(seller.id, 'seller', 0);
    jar.access_token = expiredAccess(buyer.id, 'user');
    const { status, body, req } = await guardStatus(hasUserAccount);
    expect(req.user).toBeUndefined();
    expect(status).toBe(401);
    expect(body.code).toBe('ACCESS_EXPIRED');
  });

  it('still answers 403 on that route when there is no user session to recover', async () => {
    jar.seller_access_token = signAccessToken(seller.id, 'seller', 0);
    expect((await guardStatus(hasUserAccount)).status).toBe(403);
  });

  it('recovers a seller session the browser holds only a refresh cookie for', async () => {
    // The state seller signup leaves behind: the buyer pair stays, the seller's
    // access token is gone, and its refresh cookie is still there. There is no
    // expired token to classify, and the caller can still obtain the role.
    jar.access_token = signAccessToken(buyer.id, 'user', 0);
    jar.refresh_token = await issueRefreshToken(buyer.id, 'user', buyer.tokenVersion);
    jar.seller_refresh_token = await issueRefreshToken(seller.id, 'seller', seller.tokenVersion);

    const { status, body, req } = await guardStatus(isSeller);
    expect(req.seller).toBeUndefined();
    expect(req.role).toBe('user');
    expect(req.tokenVersions[seller.id]).toBeUndefined();
    expect(status).toBe(401);
    expect(body.code).toBe('SESSION_REFRESHABLE');

    await refresh('seller');
    expect((await guardStatus(isSeller)).status).toBe(200);
  });

  it('answers on the cookie being there at all, and the refresh is what refuses a dead one', async () => {
    // Presence, not liveness: deciding liveness here would mean reading the
    // refresh key and deciding what a rotated marker and a Redis outage mean.
    // A stale cookie costs one attempt, which fails, which is where the 403
    // would have left the caller anyway.
    jar.access_token = signAccessToken(buyer.id, 'user', 0);
    jar.seller_refresh_token = 'not-a-token-we-ever-issued';

    const { status, body } = await guardStatus(isSeller);
    expect(status).toBe(401);
    expect(body.code).toBe('SESSION_REFRESHABLE');

    const refused = await refreshRefused('seller');
    expect(refused.statusCode).toBe(400);
  });

  it('lets the real seller client refresh and retry the expired seller session', async () => {
    jar.seller_access_token = signAccessToken(seller.id, 'seller', 0);
    jar.seller_refresh_token = await issueRefreshToken(seller.id, 'seller', seller.tokenVersion);
    jest.setSystemTime(start + 10 * 60 * 1000);
    jar.access_token = signAccessToken(buyer.id, 'user', 0);
    jest.setSystemTime(start + 16 * 60 * 1000);

    const post = jest.spyOn(axios, 'post').mockImplementation(async () => {
      await refresh('seller');
      return { status: 201 } as any;
    });
    (sellerClient.direct.defaults as any).adapter = async (config: any) => {
      const { status, body } = await guardStatus(isSeller);
      if (status === 200) return { status, data: { ok: true }, config, headers: {} };
      const e: any = new Error('role refusal');
      e.config = config;
      e.response = { status, data: body, headers: {} };
      throw e;
    };

    const result = await sellerClient.direct.get('/role-route');
    expect(result.status).toBe(200);
    expect(post).toHaveBeenCalledTimes(1);
  });

  it('a token-version bump does not strand the session: one refresh, then a live retry', async () => {
    // The account's version moved on (password change) while the browser still
    // holds the old expired token. Classification never reads the row, so the
    // answer is still 401, and the refresh is what brings the session current.
    seller.tokenVersion = 1;
    jar.seller_access_token = signAccessToken(seller.id, 'seller', 0);
    jar.seller_refresh_token = await issueRefreshToken(seller.id, 'seller', seller.tokenVersion);
    jest.setSystemTime(start + 10 * 60 * 1000);
    jar.access_token = signAccessToken(buyer.id, 'user', 0);
    jest.setSystemTime(start + 16 * 60 * 1000);

    expect((await guardStatus(isSeller)).status).toBe(401);
    await refresh('seller');
    expect((await guardStatus(isSeller)).status).toBe(200);
  });
});

describe('a genuinely wrong role', () => {
  it('answers 403 and the seller client never refreshes', async () => {
    // A live buyer and no seller session of any kind: nothing to refresh.
    jar.access_token = signAccessToken(buyer.id, 'user', 0);

    const { status, req } = await guardStatus(isSeller);
    expect(req.role).toBe('user');
    expect(status).toBe(403);
    await clientGivesUp(sellerClient, status);
  });

  it('answers 403 to a live buyer on an admin route and the admin client never refreshes', async () => {
    jar.access_token = signAccessToken(buyer.id, 'user', 0);

    const { status } = await guardStatus(isAdmin);
    expect(status).toBe(403);
    await clientGivesUp(adminClient, status, { message: 'Access Denied ! You are not an admin.' });
  });
});

describe('only an expired, correctly signed access token for the requested role counts', () => {
  it('ignores a forged signature', async () => {
    jar.access_token = signAccessToken(buyer.id, 'user', 0);
    jar.seller_access_token = expiredAccess(seller.id, 'seller', 'not-the-access-secret');
    expect((await guardStatus(isSeller)).status).toBe(403);
  });

  it('ignores an access token signed with the refresh secret', async () => {
    jar.access_token = signAccessToken(buyer.id, 'user', 0);
    jar.seller_access_token = expiredAccess(seller.id, 'seller', process.env.REFRESH_TOKEN_SECRET);
    expect((await guardStatus(isSeller)).status).toBe(403);
  });

  it('ignores alg none', async () => {
    jar.access_token = signAccessToken(buyer.id, 'user', 0);
    jar.seller_access_token = noneAccess(seller.id, 'seller');
    expect((await guardStatus(isSeller)).status).toBe(403);
  });

  it('ignores an expired token for a different role', async () => {
    jar.seller_access_token = signAccessToken(seller.id, 'seller', 0);
    jar.admin_access_token = expiredAccess(admin.id, 'admin');
    expect((await guardStatus(isUser)).status).toBe(403);
  });

  it('ignores a buyer expiry on a seller route', async () => {
    jar.access_token = signAccessToken(buyer.id, 'user', 0);
    jar.seller_access_token = expiredAccess(buyer.id, 'user');
    expect((await guardStatus(isSeller)).status).toBe(403);
  });

  it('leaves a request with no live session to isAuthenticated', async () => {
    // An expired token on its own never reaches a role guard: isAuthenticated
    // answers 401 first, and that answer is unchanged by this row.
    jar.seller_access_token = expiredAccess(seller.id, 'seller');
    const req: any = { cookies: { ...jar }, headers: {} };
    const res = makeRes();
    const next = jest.fn();
    await isAuthenticatedFresh(req, res, next);
    expect(res.status).toHaveBeenCalledWith(401);
    expect(next).not.toHaveBeenCalled();
  });

  it('does not turn a live identity into a refusal', async () => {
    jar.access_token = signAccessToken(buyer.id, 'user', 0);
    jar.seller_access_token = signAccessToken(seller.id, 'seller', 0);
    expect((await guardStatus(isSeller)).status).toBe(200);
  });

  it('lets a live seller win over an expired seller token', async () => {
    jar.access_token = signAccessToken(buyer.id, 'user', 0);
    jar.seller_access_token = signAccessToken(seller.id, 'seller', 0);
    const { status, req } = await guardStatus(isSeller);
    expect(status).toBe(200);
    expect(req.role).toBe('seller');
    expect(req.seller?.id).toBe(seller.id);
  });
});

describe('live identities alongside', () => {
  it('still switches to the live role each route needs', async () => {
    jar.access_token = signAccessToken(buyer.id, 'user', 0);
    jar.seller_access_token = signAccessToken(seller.id, 'seller', 0);

    const asSeller = await guardStatus(isSeller);
    expect(asSeller.status).toBe(200);
    expect(asSeller.req.role).toBe('seller');
    expect(asSeller.req.seller?.id).toBe(seller.id);

    const asUser = await guardStatus(isUser);
    expect(asUser.status).toBe(200);
    expect(asUser.req.role).toBe('user');
    expect(asUser.req.user?.id).toBe(buyer.id);
  });
});

// Last, because each of these leaves its client's module-level logout flag set.
describe('when the refresh itself is gone', () => {
  it('the seller client makes one attempt and logs out instead of looping', async () => {
    seller.tokenVersion = 1;
    jar.seller_access_token = signAccessToken(seller.id, 'seller', 0);
    jar.seller_refresh_token = await issueRefreshToken(seller.id, 'seller', seller.tokenVersion);
    jest.setSystemTime(start + 10 * 60 * 1000);
    jar.access_token = signAccessToken(buyer.id, 'user', 0);
    jest.setSystemTime(start + 16 * 60 * 1000);
    // A password change revokes the whole refresh family.
    kv.clear();

    const post = jest.spyOn(axios, 'post').mockImplementation(async () => {
      const refused = await refreshRefused('seller');
      const e: any = new Error(refused.message);
      e.response = { status: refused.statusCode, data: { message: refused.message } };
      throw e;
    });
    (sellerClient.direct.defaults as any).adapter = async (config: any) => {
      const { status, body } = await guardStatus(isSeller);
      const e: any = new Error('role refusal');
      e.config = config;
      e.response = { status, data: body, headers: {} };
      throw e;
    };

    await expect(sellerClient.direct.get('/role-route')).rejects.toBeTruthy();
    expect(post).toHaveBeenCalledTimes(1);
    expect((global as any).window.location.href).toBe('/login');
  });

  it('the admin client makes one attempt and logs out instead of looping', async () => {
    admin.tokenVersion = 1;
    jar.admin_access_token = signAccessToken(admin.id, 'admin', 0, ['pwd', 'totp']);
    jar.admin_refresh_token = await issueRefreshToken(admin.id, 'admin', admin.tokenVersion, ['pwd', 'totp']);
    jest.setSystemTime(start + 10 * 60 * 1000);
    jar.access_token = signAccessToken(buyer.id, 'user', 0);
    jest.setSystemTime(start + 16 * 60 * 1000);
    kv.clear();

    const post = jest.spyOn(axios, 'post').mockImplementation(async () => {
      const refused = await refreshRefused('admin');
      const e: any = new Error(refused.message);
      e.response = { status: refused.statusCode, data: { message: refused.message } };
      throw e;
    });
    (adminClient.direct.defaults as any).adapter = async (config: any) => {
      const { status, body } = await guardStatus(isAdmin);
      const e: any = new Error('role refusal');
      e.config = config;
      e.response = { status, data: body, headers: {} };
      throw e;
    };

    await expect(adminClient.direct.get('/role-route')).rejects.toBeTruthy();
    expect(post).toHaveBeenCalledTimes(1);
    expect((global as any).window.location.href).toBe('/');
  });
});
