// A password change ends every session that existed when it started, and the token
// version is the half of that which reaches the access tokens already in flight.
// The bump used to be written as `(row.tokenVersion ?? 0) + 1`: a number computed
// from a row read before the handler's awaits. Two changes that overlap both
// compute the same next value, the second write puts the first one back, and the
// account's generation advances once for two changes. The session that pays for it
// is the one a login opens in the gap: it is issued the number the second change
// is about to write, so the second change does not distinguish it from the
// generation it created, and the refresh handler's version check lets it keep
// minting access tokens after the password moved.
//
// The store below is what makes these cases mean anything. It hands back a copy on
// every read, applies `increment` the way Mongo does - added to the stored number,
// created with the operand when the field is absent, refused on a stored null -
// and the overlap case holds both writes at a barrier until both handlers have
// read, which is the interleaving the awaits in the handler allow. A double that
// accepted a plain number as an increment, or that handed back the live row object,
// would pass on the broken code.
//
// The refresh cases go through the real refresh handler, so what is asserted is a
// request being refused rather than a field differing.

type Row = {
  id: string;
  email?: string;
  name?: string;
  password?: string | null;
  tokenVersion?: number | null;
  role?: string;
  isBlocked?: boolean;
  isDeleted?: boolean;
};

const store: { users: Map<string, Row>; sellers: Map<string, Row> } = {
  users: new Map(),
  sellers: new Map(),
};

// Both overlapping writes wait here until the expected number have arrived, so
// both handlers have read before either writes.
let barrier: { size: number; waiting: (() => void)[] } | null = null;

const clone = (row: Row | null | undefined): Row | null => (row ? { ...row } : null);

const findRow = (table: Map<string, Row>, where: any): Row | null => {
  if (!where) return null;
  if (where.id) return clone(table.get(where.id) ?? null);
  if (where.email) {
    for (const row of table.values()) if (row.email === where.email) return clone(row);
  }
  return null;
};

// Mongo's $inc: added to a number, the operand when the field is absent, and a
// hard error on a stored null. Everything else in `data` is a plain set.
const applyUpdate = (table: Map<string, Row>, args: any): Row => {
  const where = args.where;
  const stored = where?.id ? table.get(where.id) : [...table.values()].find((r) => r.email === where?.email);
  if (!stored) throw new Error("Record to update not found");
  const next: any = { ...stored };
  for (const [key, value] of Object.entries(args.data ?? {})) {
    if (value && typeof value === "object" && "increment" in (value as any)) {
      const current = next[key];
      if (current === null) {
        throw new Error("Cannot apply $inc to a value of non-numeric type");
      }
      next[key] = Number(current ?? 0) + Number((value as any).increment);
    } else {
      next[key] = value;
    }
  }
  table.set(stored.id, next);
  return clone(next) as Row;
};

const tableUpdate = async (table: Map<string, Row>, args: any) => {
  if (barrier) {
    const current = barrier;
    await new Promise<void>((resolve) => {
      current.waiting.push(resolve);
      if (current.waiting.length === current.size) {
        current.waiting.splice(0).forEach((release) => release());
      }
    });
  }
  return applyUpdate(table, args);
};

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    users: {
      findUnique: jest.fn(async (args: any) => findRow(store.users, args?.where)),
      update: jest.fn(async (args: any) => tableUpdate(store.users, args)),
    },
    sellers: {
      findUnique: jest.fn(async (args: any) => findRow(store.sellers, args?.where)),
      update: jest.fn(async (args: any) => tableUpdate(store.sellers, args)),
    },
  },
}));

const kv = new Map<string, string>();

jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: {
    set: jest.fn(async (key: string, value: string) => {
      kv.set(key, value);
      return "OK";
    }),
    get: jest.fn(async (key: string) => kv.get(key) ?? null),
    ttl: jest.fn(async (key: string) => (kv.has(key) ? 3600 : -2)),
    del: jest.fn(async (...keys: string[]) => {
      keys.forEach((key) => kv.delete(key));
      return keys.length;
    }),
    scan: jest.fn(async (_cursor: string, _match: string, pattern: string) => {
      const prefix = pattern.slice(0, -1);
      return ["0", [...kv.keys()].filter((key) => key.startsWith(prefix))];
    }),
  },
}));

jest.mock("@packages/libs/auth/session-revocation", () => ({
  __esModule: true,
  markSessionsRevoked: jest.fn().mockResolvedValue(undefined),
}));

jest.mock("../../apps/auth-service/src/controllers/auth/shared", () => ({
  logger: {
    forRequest: () => ({
      info: jest.fn(),
      debug: jest.fn(),
      error: jest.fn(),
      authSuccess: jest.fn(),
      performanceMetric: jest.fn(),
    }),
  },
  stripe: {},
}));

jest.mock("../../apps/auth-service/src/utils/auth.helper", () => ({
  validatePasswordStrength: jest.fn(),
  handleForgetPassword: jest.fn(),
  verifyForgetPasswordOtp: jest.fn(),
  isPasswordResetAllowed: jest.fn().mockResolvedValue(true),
  consumePasswordResetGrant: jest.fn().mockResolvedValue(undefined),
  sendPasswordChangedEmail: jest.fn().mockResolvedValue(undefined),
  normalizePhone: (s: string) => s,
  phoneVariants: (s: string) => [s],
  validateRegistrationData: jest.fn(),
  verifyUserRegistrationOtp: jest.fn(),
  checkOtpRestrictions: jest.fn(),
  sendOtp: jest.fn(),
  trackOtpRequests: jest.fn(),
}));

jest.mock("../../apps/auth-service/src/utils/password-hash", () => ({
  hashPassword: async () => "hashed",
  rehashPasswordOnLogin: jest.fn(),
}));

jest.mock("bcryptjs", () => ({
  __esModule: true,
  default: {
    compare: jest.fn().mockResolvedValue(true),
    hash: jest.fn().mockResolvedValue("hashed"),
  },
  compare: jest.fn().mockResolvedValue(true),
  hash: jest.fn().mockResolvedValue("hashed"),
}));

jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));

import crypto from "crypto";
import jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";
import { issueRefreshToken } from "../../apps/auth-service/src/utils/refresh-tokens";
import { updateUserPassword } from "../../apps/auth-service/src/controllers/auth/password";
import { refreshToken } from "../../apps/auth-service/src/controllers/auth/user-auth";

process.env.ACCESS_TOKEN_SECRET = crypto.randomBytes(32).toString("hex");
process.env.REFRESH_TOKEN_SECRET = crypto.randomBytes(32).toString("hex");

const jar: Record<string, string> = {};

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.cookie = jest.fn((name: string, value: string) => {
    jar[name] = value;
    return res;
  });
  res.clearCookie = jest.fn((name: string) => {
    delete jar[name];
    return res;
  });
  return res;
};

const changePassword = async () => {
  const res = makeRes();
  const next = jest.fn();
  await updateUserPassword(
    {
      user: { id: "u1" },
      body: {
        currentPassword: "Oldpass1",
        newPassword: "N3wpass!!",
        confirmPassword: "N3wpass!!",
      },
    } as any,
    res,
    next,
  );
  return { res, next };
};

const refresh = async () => {
  const res = makeRes();
  const next = jest.fn();
  await refreshToken({ cookies: { ...jar }, body: {} } as any, res, next);
  return { res, next };
};

// A refresh key that outlived the revoke. endAllSessionsOrFail scans the keys, so a
// key the scan had already passed survives the change - the stray session
// endStraySessionsAfterWrite exists to shrink, and the case the version check is
// there for. Putting it back is what makes the refusal below the version check and
// not just a missing key.
const reviveKey = (token: string) => {
  const { jti } = jwt.decode(token) as { jti: string };
  kv.set(`refresh:user:u1:${jti}`, "1");
};

const account = (overrides: Partial<Row> = {}): Row => ({
  id: "u1",
  email: "u1@example.com",
  name: "U One",
  password: "old",
  tokenVersion: 0,
  role: "user",
  isBlocked: false,
  isDeleted: false,
  ...overrides,
});

beforeEach(() => {
  jest.clearAllMocks();
  store.users.clear();
  store.sellers.clear();
  kv.clear();
  for (const name of Object.keys(jar)) delete jar[name];
  barrier = null;
  (bcrypt.compare as unknown as jest.Mock).mockResolvedValue(true);
});

it("refuses a refresh token minted before the change", async () => {
  // The property the bump exists for, driven through the real refresh handler: the
  // session was issued at generation 3, the change moves the account to 4, and the
  // next refresh is refused rather than answered with a new access token. Drop the
  // bump entirely and this session refreshes for the rest of its seven days.
  store.users.set("u1", account({ tokenVersion: 3 }));
  const token = await issueRefreshToken("u1", "user", 3);
  jar.refresh_token = token;

  const changed = await changePassword();
  expect(changed.res.status).toHaveBeenCalledWith(200);
  expect(changed.next).not.toHaveBeenCalled();
  expect(store.users.get("u1")!.tokenVersion).toBe(4);
  reviveKey(token);

  const { res, next } = await refresh();

  expect(res.status).not.toHaveBeenCalledWith(201);
  expect(res.cookie).not.toHaveBeenCalled();
  expect(next.mock.calls[0][0].code).toBe("SESSION_STALE");
});

it("keeps both bumps when two changes overlap", async () => {
  // Two password changes on the same account, both reading the row before either
  // writes - the order the awaits in the handler allow. Read-then-write ends at 1:
  // one change's bump is lost, and the account's version no longer counts the
  // changes made to it.
  store.users.set("u1", account({ tokenVersion: 0 }));
  barrier = { size: 2, waiting: [] };

  const [first, second] = await Promise.all([changePassword(), changePassword()]);

  expect(first.res.status).toHaveBeenCalledWith(200);
  expect(second.res.status).toHaveBeenCalledWith(200);
  expect(store.users.get("u1")!.tokenVersion).toBe(2);
});

it("ends the session a login opened between two overlapping changes", async () => {
  // The harm of the lost bump, at the request. A login landing between the two
  // writes is issued generation 1, the number the first change wrote and the
  // second computed from its stale read. On read-then-write the second write puts
  // 1 back, so that session's version still matches the row and it keeps
  // refreshing after a password change that was meant to end it.
  store.users.set("u1", account({ tokenVersion: 0 }));
  barrier = { size: 2, waiting: [] };

  await Promise.all([changePassword(), changePassword()]);

  jar.refresh_token = await issueRefreshToken("u1", "user", 1);
  const { res, next } = await refresh();

  expect(res.status).not.toHaveBeenCalledWith(201);
  expect(next.mock.calls[0][0].code).toBe("SESSION_STALE");
});

it("writes 1 over a stored null version instead of failing the change", async () => {
  // Legacy data: a row whose field is present and null. Mongo refuses $inc on a
  // non-numeric field, so a bare increment would fail the whole password write and
  // the account could not change its password at all. A missing row is a different
  // case and does not reach the write: the handler answers it before this point.
  store.users.set("u1", account({ tokenVersion: null }));
  const token = await issueRefreshToken("u1", "user", 0);
  jar.refresh_token = token;

  const { res, next } = await changePassword();

  expect(next).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(200);
  expect(store.users.get("u1")!.tokenVersion).toBe(1);

  reviveKey(token);
  const refreshed = await refresh();
  expect(refreshed.res.status).not.toHaveBeenCalledWith(201);
  expect(refreshed.next.mock.calls[0][0].code).toBe("SESSION_STALE");
});

it("refuses the change for an account that no longer exists, without writing", async () => {
  // The other half of the null case: no row at all is not a version to bump, it is
  // a request for an account that is gone, and it is answered as such.
  jar.refresh_token = await issueRefreshToken("u1", "user", 0);

  const { res, next } = await changePassword();

  expect(res.status).not.toHaveBeenCalledWith(200);
  expect(next).toHaveBeenCalledTimes(1);
  expect(next.mock.calls[0][0].statusCode).toBe(401);
  expect(store.users.size).toBe(0);
});
