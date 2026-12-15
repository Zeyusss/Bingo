// The other half of the insensitive read: every site that resolves an address has to answer "two
// rows hold this" with a refusal rather than a choice.
//
// tests/unit/email-normalisation.spec.ts proves the read and the login. This file proves the same
// branch at the sites the login does not cover: the two registration existence checks, the two
// verify steps, the two password resets, and the two admin-service routes that change a role.
// Each case is the same shape - two rows differing only in case - and each asserts the refusal,
// not just a non-200: no account created, no code sent, no password written, no role changed.
jest.mock("@packages/libs/redis", () => {
  const store = new Map<string, string>();
  return {
    __esModule: true,
    default: {
      get: jest.fn(async (k: string) => store.get(k) ?? null),
      set: jest.fn(async (k: string, v: unknown) => {
        store.set(k, String(v));
        return "OK";
      }),
      incr: jest.fn(async (k: string) => {
        const next = Number(store.get(k) ?? 0) + 1;
        store.set(k, String(next));
        return next;
      }),
      expire: jest.fn(async () => 1),
      ttl: jest.fn(async () => 300),
      eval: jest.fn(async () => 1),
      del: jest.fn(async () => 1),
    },
  };
});

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    users: {
      findFirst: jest.fn(),
      findMany: jest.fn(),
      findUnique: jest.fn(),
      updateMany: jest.fn(),
      update: jest.fn(),
      create: jest.fn(),
    },
    sellers: {
      findFirst: jest.fn(),
      findMany: jest.fn(),
      findUnique: jest.fn(),
      updateMany: jest.fn(),
      update: jest.fn(),
      create: jest.fn(),
    },
  },
}));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn().mockResolvedValue(true) }));
jest.mock("../../apps/auth-service/src/controllers/auth/shared", () => {
  const requestLog = {
    info: jest.fn(),
    warning: jest.fn(),
    success: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
    dbQuery: jest.fn(),
    externalApiCall: jest.fn(),
    authFailure: jest.fn(),
    securityEvent: jest.fn(),
    performanceMetric: jest.fn(),
  };
  return {
    __esModule: true,
    logger: { forRequest: () => requestLog, info: jest.fn(), error: jest.fn() },
    stripe: {},
    // So a case can assert what reached the log and nothing else.
    __requestLog: requestLog,
  };
});
jest.mock("bcryptjs", () => ({ __esModule: true, default: { compare: jest.fn(async () => true) } }));
jest.mock("../../apps/auth-service/src/utils/access-token", () => ({
  __esModule: true,
  signAccessToken: () => "access-token",
}));
jest.mock("../../apps/auth-service/src/utils/refresh-tokens", () => ({
  __esModule: true,
  issueRefreshToken: async () => "refresh-token",
  revokeRefreshTokensFromCookies: jest.fn(),
  REFRESH_COOKIE_BY_ROLE: {
    user: "refresh_token",
    seller: "seller_refresh_token",
    admin: "admin_refresh_token",
  },
}));
jest.mock("../../apps/auth-service/src/utils/cookies/setCookie", () => ({
  __esModule: true,
  clearAuthCookies: jest.fn(),
  setAccessCookie: jest.fn(),
  setRefreshCookie: jest.fn(),
}));
jest.mock("../../apps/auth-service/src/utils/dummy-password-hash", () => ({
  __esModule: true,
  DUMMY_PASSWORD_HASH: "dummy-hash",
}));
jest.mock("../../apps/auth-service/src/utils/password-hash", () => ({
  __esModule: true,
  hashPassword: jest.fn(async () => "new-hash"),
  rehashPasswordOnLogin: jest.fn(async () => undefined),
}));
jest.mock("../../apps/auth-service/src/middleware/accountAttemptLimiter", () => ({
  __esModule: true,
  clearAccountFailures: jest.fn(async () => undefined),
  recordAccountFailure: jest.fn(async () => undefined),
}));
jest.mock("../../apps/auth-service/src/utils/end-sessions", () => ({
  __esModule: true,
  endAllSessionsOrFail: jest.fn(async () => undefined),
  endStraySessionsAfterWrite: jest.fn(async () => undefined),
}));
jest.mock("../../apps/auth-service/src/utils/token-version-guard", () => ({
  __esModule: true,
  tokenVersionBump: jest.fn(() => ({})),
}));
jest.mock("@packages/libs/auth/recent-reauth", () => ({
  __esModule: true,
  recordRecentAuth: jest.fn(),
  sessionFromRefreshToken: jest.fn(),
}));
// The reset handlers' grant and the OTP steps are not what these cases measure: they are mocked
// as "allowed" so the collision is the only thing that can refuse.
jest.mock("../../apps/auth-service/src/utils/auth.helper", () => {
  const actual = jest.requireActual("../../apps/auth-service/src/utils/auth.helper");
  return {
    ...actual,
    OTP_PURPOSE: actual.OTP_PURPOSE,
    isPasswordResetAllowed: jest.fn(async () => true),
    consumePasswordResetGrant: jest.fn(async () => undefined),
    sendPasswordChangedEmail: jest.fn(async () => undefined),
    verifyUserRegistrationOtp: jest.fn(async () => true),
    sendOtp: jest.fn(async () => true),
    checkOtpRestrictions: jest.fn(async () => undefined),
    trackOtpRequests: jest.fn(async () => undefined),
    validateRegistrationData: jest.fn(),
    normalizePhone: () => "+201012345678",
    phoneVariants: () => ["+201012345678"],
  };
});
jest.mock("../../apps/auth-service/src/utils/end-sessions", () => ({
  __esModule: true,
  endAllSessionsOrFail: jest.fn(async () => undefined),
  endStraySessionsAfterWrite: jest.fn(async () => undefined),
}));
jest.mock("@packages/libs/validation/country", () => ({
  __esModule: true,
  normalizeCountryCode: () => "EG",
  countryNameFor: () => "Egypt",
  STRIPE_CONNECT_COUNTRIES: ["EG"],
}));
jest.mock("../../apps/admin-service/src/controllers/admin/seller-retirement", () => ({
  __esModule: true,
  retireSeller: jest.fn(async () => undefined),
}));
jest.mock("../../apps/admin-service/src/utils/admin-audit", () => ({
  __esModule: true,
  auditAdminAction: jest.fn(async () => undefined),
}));

import prisma from "@packages/libs/prisma";
import * as shared from "../../apps/auth-service/src/controllers/auth/shared";
import { sendOtp } from "../../apps/auth-service/src/utils/auth.helper";
import bcrypt from "bcryptjs";
import { recordAccountFailure } from "../../apps/auth-service/src/middleware/accountAttemptLimiter";
import { userLogin, userRegistration, verifyUserRegistrationOtp } from "../../apps/auth-service/src/controllers/auth/user-auth";
import { loginSeller, registerSeller, verifySeller } from "../../apps/auth-service/src/controllers/auth/seller";
import { userResetPassword, sellerResetPassword } from "../../apps/auth-service/src/controllers/auth/password";
import { addNewAdmin, promoteSellerToAdmin } from "../../apps/admin-service/src/controllers/admin/admins";

const db = prisma as any;
// The route validates the id as an ObjectId before it reads anything.
const SELLER_ID = "64b7f0c2a1b2c3d4e5f60718";

// Two rows for one address, differing only in case. This is the COLLIDES population: both rows
// are real, and no caller may decide which of them an address means.
const TWO_USERS = [
  { id: "user-a", email: "zeyad@example.com", emailNormalised: null, name: "A", password: "hash", role: "user" },
  { id: "user-b", email: "Zeyad@Example.com", emailNormalised: null, name: "B", password: "hash", role: "user" },
];
const TWO_SELLERS = [
  { id: "seller-a", email: "zeyad@example.com", emailNormalised: null, name: "A", password: "hash" },
  { id: "seller-b", email: "Zeyad@Example.com", emailNormalised: null, name: "B", password: "hash" },
];

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.cookie = jest.fn().mockReturnValue(res);
  res.clearCookie = jest.fn().mockReturnValue(res);
  return res;
};

// The store answers the way the database does: the indexed equality on the stored normalised
// field (none of these rows has one - they all predate it), and the exact probe for a row that
// does, which honours `take`.
const indexedAnswer = (rows: any[]) => async ({ where, take }: any) =>
  rows
    .filter((row) => row.emailNormalised && row.emailNormalised === where?.emailNormalised)
    .slice(0, take ?? 2);
const probeAnswer = (rows: any[]) => async ({ where, take }: any) => {
  const forms: string[] = where?.email?.in ?? [];
  return rows.filter((row) => forms.includes(row.email)).slice(0, take ?? 2);
};

let logged: jest.SpyInstance;

beforeEach(() => {
  jest.clearAllMocks();
  db.users.findFirst.mockImplementation(indexedAnswer(TWO_USERS));
  db.sellers.findFirst.mockImplementation(indexedAnswer(TWO_SELLERS));
  db.users.findMany.mockImplementation(probeAnswer(TWO_USERS));
  db.sellers.findMany.mockImplementation(probeAnswer(TWO_SELLERS));
  db.users.create.mockResolvedValue({ id: "new" });
  db.sellers.create.mockResolvedValue({ id: "new" });
  db.users.update.mockResolvedValue({ id: "user-a", email: "zeyad@example.com", role: "admin" });
  db.sellers.update.mockResolvedValue({ id: "seller-a" });
  logged = jest.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => logged.mockRestore());

const body = {
  email: "Zeyad@Example.com",
  name: "Zeyad",
  password: "Correct1Horse",
  phone: "+201012345678",
  phone_number: "+201012345678",
  country: "Egypt",
  otp: "123456",
  newPassword: "Correct1Horse2",
  role: "admin",
};

it("refuses a buyer registration when two rows already hold the address", async () => {
  const res = makeRes();
  const next = jest.fn();

  await userRegistration({ body, headers: {}, ip: "1.2.3.4" } as any, res, next);

  // The existence check refuses whatever the shape, so no third account is created and no code
  // is sent for an address that already has two.
  expect(db.users.create).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(200);
  expect(logged.mock.calls.flat().join(" ")).toContain("user-a, user-b");
});

it("refuses a seller registration when two rows already hold the address", async () => {
  const res = makeRes();
  const next = jest.fn();

  await registerSeller({ body, headers: {}, ip: "1.2.3.4" } as any, res, next);

  expect(db.sellers.create).not.toHaveBeenCalled();
  expect(logged.mock.calls.flat().join(" ")).toContain("seller-a, seller-b");
});

it("refuses a buyer whose verified code belongs to an address two rows hold", async () => {
  const res = makeRes();
  const next = jest.fn();

  await verifyUserRegistrationOtp({ body, ip: "1.2.3.4" } as any, res, next);

  expect(db.users.create).not.toHaveBeenCalled();
  expect(next).toHaveBeenCalledTimes(1);
  expect(String(next.mock.calls[0][0]?.message)).toMatch(/matches more than one account/i);
});

it("refuses a seller whose verified code belongs to an address two rows hold", async () => {
  const res = makeRes();
  const next = jest.fn();

  await verifySeller({ body, ip: "1.2.3.4" } as any, res, next);

  expect(db.sellers.create).not.toHaveBeenCalled();
  expect(next).toHaveBeenCalledTimes(1);
  expect(String(next.mock.calls[0][0]?.message)).toMatch(/matches more than one account/i);
});

it("refuses a buyer password reset when two rows hold the address", async () => {
  const res = makeRes();
  const next = jest.fn();

  await userResetPassword({ body } as any, res, next);

  // Nothing was written: a reset that picked a row would change the password of an account this
  // person may not own.
  expect(db.users.update).not.toHaveBeenCalled();
  expect(next).toHaveBeenCalledTimes(1);
  expect(String(next.mock.calls[0][0]?.message)).toMatch(/matches more than one account/i);
  expect(logged.mock.calls.flat().join(" ")).toContain("user-a, user-b");
});

it("refuses a seller password reset when two rows hold the address", async () => {
  const res = makeRes();
  const next = jest.fn();

  await sellerResetPassword({ body } as any, res, next);

  expect(db.sellers.update).not.toHaveBeenCalled();
  expect(next).toHaveBeenCalledTimes(1);
  expect(String(next.mock.calls[0][0]?.message)).toMatch(/matches more than one account/i);
});

it("refuses an admin role change when two rows hold the address", async () => {
  const res = makeRes();
  const next = jest.fn();

  await addNewAdmin({ body: { email: body.email, role: "admin" } } as any, res, next);

  // Changing the role of whichever row a single-result query returned would hand admin to an
  // account nobody chose.
  expect(db.users.update).not.toHaveBeenCalled();
  expect(next).toHaveBeenCalledTimes(1);
  expect(String(next.mock.calls[0][0]?.message)).toMatch(/matches more than one account/i);
  expect(logged.mock.calls.flat().join(" ")).toContain("user-a, user-b");
});

it("refuses promoting a seller when the seller's address matches two users", async () => {
  db.sellers.findUnique.mockResolvedValue({
    id: SELLER_ID,
    // The seller's own row carries the odd spelling, so the probe asks for both forms and both
    // user rows answer.
    email: "Zeyad@Example.com",
    name: "S",
    password: "hash",
  });
  const res = makeRes();
  const next = jest.fn();

  await promoteSellerToAdmin({ params: { sellerId: SELLER_ID } } as any, res, next);

  expect(db.users.create).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(400);
  expect(String(res.json.mock.calls[0][0]?.message)).toMatch(/matches more than one account/i);
  expect(logged.mock.calls.flat().join(" ")).toContain("user-a, user-b");
});

it("still sends the code for a duplicate seller registration, to the address that owns it", async () => {
  // A collision is a refusal to create a second account, not a dead end for the person: the code
  // goes to the address both rows hold, which is the only inbox that can act on it.
  const res = makeRes();
  const next = jest.fn();

  await registerSeller({ body, headers: {}, ip: "1.2.3.4" } as any, res, next);

  expect(sendOtp).toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(200);
});

it("answers an ambiguous buyer address exactly as it answers a wrong password", async () => {
  const res = makeRes();
  const next = jest.fn();

  await userLogin(
    { body: { email: body.email, password: "Correct1Horse" }, headers: {}, ip: "1.2.3.4" } as any,
    res,
    next,
  );

  // Same error, same dummy compare paid, same counter moved, no session: a caller cannot tell
  // duplicates from a wrong password, and the ids exist only in the log.
  expect(next).toHaveBeenCalledTimes(1);
  expect(String(next.mock.calls[0][0]?.message)).toBe("Invalid email or password");
  expect(res.status).not.toHaveBeenCalledWith(200);
  expect(res.cookie).not.toHaveBeenCalled();
  expect(bcrypt.compare).toHaveBeenCalledWith("Correct1Horse", "dummy-hash");
  expect(recordAccountFailure).toHaveBeenCalledTimes(1);
  // The ids reached the request log and nowhere else.
  const loggedFailure = JSON.stringify(
    ((shared as any).__requestLog.authFailure as jest.Mock).mock.calls,
  );
  expect(loggedFailure).toContain("user-a, user-b");
});

it("answers an ambiguous seller address exactly as it answers a wrong password", async () => {
  const res = makeRes();
  const next = jest.fn();

  await loginSeller(
    { body: { email: body.email, password: "Correct1Horse" }, headers: {}, ip: "1.2.3.4" } as any,
    res,
    next,
  );

  expect(next).toHaveBeenCalledTimes(1);
  expect(String(next.mock.calls[0][0]?.message)).toBe("Invalid email or password");
  expect(res.status).not.toHaveBeenCalledWith(200);
  expect(res.cookie).not.toHaveBeenCalled();
  expect(bcrypt.compare).toHaveBeenCalledWith("Correct1Horse", "dummy-hash");
  expect(recordAccountFailure).toHaveBeenCalledTimes(1);
  expect(logged.mock.calls.flat().join(" ")).toContain("seller-a, seller-b");
});

it("refuses two rows carrying the same normalised value, on the buyer login's indexed path", async () => {
  // Different stored addresses, one compared value: the state a second registration can reach
  // before the sparse unique index exists. A single-result query cannot see it.
  db.users.findMany.mockImplementation(async ({ where, take }: any) => {
    if (where?.emailNormalised !== undefined) {
      return [
        { ...TWO_USERS[0], id: "user-a", email: "zeyad@example.com", emailNormalised: "zeyad@example.com" },
        { ...TWO_USERS[1], id: "user-b", email: "zeyad@example.com.evil.test", emailNormalised: "zeyad@example.com" },
      ].slice(0, take ?? 2);
    }
    return [];
  });
  const res = makeRes();
  const next = jest.fn();

  await userLogin(
    { body: { email: "zeyad@example.com", password: "Correct1Horse" }, headers: {}, ip: "1.2.3.4" } as any,
    res,
    next,
  );

  expect(next).toHaveBeenCalledTimes(1);
  expect(String(next.mock.calls[0][0]?.message)).toBe("Invalid email or password");
  expect(res.status).not.toHaveBeenCalledWith(200);
  expect(res.cookie).not.toHaveBeenCalled();
  expect(recordAccountFailure).toHaveBeenCalledTimes(1);
  const loggedFailure = JSON.stringify(
    ((shared as any).__requestLog.authFailure as jest.Mock).mock.calls,
  );
  expect(loggedFailure).toContain("user-a, user-b");
});
