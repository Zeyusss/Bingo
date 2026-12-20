// The sign-in, as the server now runs it: password, then a challenge, then a session.
//
// The whole point of the cut is that no session exists until a code is accepted, so that is
// what these cases assert on the wire: the cookie jar after the password step, the cookies
// the session sets, the claim inside them, and what a spent challenge or a spent recovery
// code can do afterwards. The controllers and the challenge module are the real ones; the
// account rows are the row store the helpers provide, and Redis is an in-memory stand-in
// with the same command shapes.
import express from "express";
import { once } from "events";
import * as jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";

jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: {} }));
jest.mock("@packages/libs/audit/audit-log", () => ({
  __esModule: true,
  writeAuditLog: jest.fn(async () => undefined),
  reportAuditFailure: jest.fn(),
}));
jest.mock("@packages/libs/redis", () => {
  const rows = new Map<string, { value: string; expiresAt: number }>();
  const live = (key: string) => {
    const row = rows.get(key);
    if (!row) return null;
    if (row.expiresAt && row.expiresAt <= Date.now()) {
      rows.delete(key);
      return null;
    }
    return row;
  };
  const api = {
    get: jest.fn(async (key: string) => live(key)?.value ?? null),
    set: jest.fn(async (key: string, value: string, ...rest: any[]) => {
      let ttl = 0;
      let nx = false;
      for (let i = 0; i < rest.length; i += 1) {
        const token = String(rest[i]).toUpperCase();
        if (token === "EX") {
          ttl = Number(rest[i + 1]);
          i += 1;
        } else if (token === "NX") nx = true;
      }
      if (nx && live(key)) return null;
      rows.set(key, { value: String(value), expiresAt: ttl ? Date.now() + ttl * 1000 : 0 });
      return "OK";
    }),
    del: jest.fn(async (...keys: any[]) => {
      let removed = 0;
      for (const key of keys.flat()) if (rows.delete(String(key))) removed += 1;
      return removed;
    }),
    incr: jest.fn(async (key: string) => {
      const next = Number(live(key)?.value ?? 0) + 1;
      rows.set(key, { value: String(next), expiresAt: live(key)?.expiresAt ?? 0 });
      return next;
    }),
    expire: jest.fn(async (key: string, seconds: number) => {
      const row = live(key);
      if (!row) return 0;
      row.expiresAt = Date.now() + seconds * 1000;
      return 1;
    }),
    ttl: jest.fn(async (key: string) => {
      const row = live(key);
      if (!row) return -2;
      if (!row.expiresAt) return -1;
      return Math.max(0, Math.round((row.expiresAt - Date.now()) / 1000));
    }),
    scan: jest.fn(async (_cursor: string, _m: string, pattern: string) => {
      const prefix = String(pattern).replace(/\*$/, "");
      return ["0", [...rows.keys()].filter((key) => key.startsWith(prefix))];
    }),
    __rows: rows,
  };
  return { __esModule: true, default: api };
});

import prisma from "@packages/libs/prisma";
import redis from "@packages/libs/redis";
import { prismaDouble } from "../helpers/prisma-double";
import { loginAdmin } from "../../apps/auth-service/src/controllers/auth/admin";
import {
  confirmAdminTotpEnrolment,
  startAdminTotpEnrolment,
  verifyAdminRecoveryCode,
  verifyAdminTotp,
} from "../../apps/auth-service/src/controllers/auth/admin-mfa";
import { hotpValue, totpStepAt } from "../../packages/libs/auth/totp";
import { base32Decode } from "../../packages/libs/auth/totp";
import { generateTotpSecret } from "../../packages/libs/auth/totp";
import { openAdminSecret } from "../../packages/libs/auth/secret-box";

const ACCESS_SECRET = "test-access-token-secret";
const REFRESH_SECRET = "test-refresh-token-secret";
process.env.ACCESS_TOKEN_SECRET = ACCESS_SECRET;
process.env.REFRESH_TOKEN_SECRET = REFRESH_SECRET;

const SCHEMA = {
  users: [
    "id",
    "name",
    "email",
    "emailNormalised",
    "password",
    "role",
    "tokenVersion",
    "isBlocked",
    "isDeleted",
    "createdAt",
    "updatedAt",
    "avatarId",
    "totpSecretSealed",
    "totpEnrolledAt",
    "totpPendingSealed",
    "totpPendingAt",
  ],
  admin_recovery_codes: ["id", "userId", "codeHash", "createdAt", "usedAt"],
};

const db = prisma as any;
const store = redis as any;
const PASSWORD = "correct horse battery";
const passwordHash = bcrypt.hashSync(PASSWORD, 10);

let double: ReturnType<typeof prismaDouble>;
let server: any;
let base = "";

const adminRow = (over: Record<string, any> = {}) => ({
  id: "admin-1",
  name: "Operator",
  email: "admin@bingo.test",
  emailNormalised: "admin@bingo.test",
  password: passwordHash,
  role: "admin",
  tokenVersion: 0,
  isBlocked: false,
  isDeleted: false,
  createdAt: new Date("2026-12-01T00:00:00Z"),
  updatedAt: new Date("2026-12-01T00:00:00Z"),
  ...over,
});

const app = express();
app.use(express.json());
// The controllers read req.cookies, so the header is parsed here. cookie-parser would be the
// obvious choice, but CodeQL's js/missing-csrf-middleware treats a cookie middleware without
// CSRF as a finding and this is a test server with no browser in front of it.
app.use((req: any, _res: any, next: any) => {
  req.cookies = Object.fromEntries(
    String(req.headers.cookie ?? "")
      .split(";")
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => {
        const eq = part.indexOf("=");
        return [part.slice(0, eq), part.slice(eq + 1)];
      }),
  );
  next();
});
app.post("/api/login-admin", loginAdmin);
app.post("/api/admin-mfa/verify", verifyAdminTotp);
app.post("/api/admin-mfa/recovery", verifyAdminRecoveryCode);
app.post("/api/admin-mfa/enrol/start", startAdminTotpEnrolment);
app.post("/api/admin-mfa/enrol/confirm", confirmAdminTotpEnrolment);
app.use((err: any, _req: any, res: any, _next: any) => {
  res.status(err?.statusCode ?? 500).json({ message: err?.message, code: err?.code });
});

beforeAll(async () => {
  server = app.listen(0);
  await once(server, "listening");
  base = `http://127.0.0.1:${server.address().port}`;
});

afterAll(() => server?.close());

beforeEach(() => {
  double = prismaDouble(SCHEMA, { users: [], admin_recovery_codes: [] });
  for (const key of Object.keys(db)) delete db[key];
  Object.assign(db, double.client);
  store.__rows.clear();
  jest.clearAllMocks();
});

/** The cookies a response set, by name. */
const cookiesOf = (response: Response): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const line of response.headers.getSetCookie?.() ?? []) {
    const [pair] = line.split(";");
    const eq = pair.indexOf("=");
    out[pair.slice(0, eq)] = pair.slice(eq + 1);
  }
  return out;
};

const post = async (path: string, body: Record<string, unknown>, cookie?: string) => {
  const response = await fetch(`${base}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify(body),
  });
  return { response, cookies: cookiesOf(response), body: await response.json().catch(() => ({})) };
};

const signIn = async (row = adminRow()) => {
  double.setRows("users", [row]);
  const login = await post("/api/login-admin", { email: row.email, password: PASSWORD });
  return { row, login };
};

/** The code an authenticator app would show now, for a seed sealed on the row. */
const currentCode = (row: any, offset = 0) => {
  const secret = openAdminSecret(row.totpSecretSealed);
  return hotpValue(base32Decode(secret), totpStepAt(Date.now()) + offset);
};

describe("the password step", () => {
  it("signs nobody in: no session cookie, and a challenge instead", async () => {
    const { login } = await signIn(adminRow({ totpEnrolledAt: new Date(), totpSecretSealed: "v1.a.b.c" }));

    expect(login.response.status).toBe(200);
    expect(login.body.mfaRequired).toBe(true);
    expect(login.cookies.admin_mfa_challenge).toBeTruthy();
    expect(login.cookies.admin_access_token ?? "").toBe("");
    expect(login.cookies.admin_refresh_token ?? "").toBe("");
  });

  it("asks an admin with no factor to set one up, and gives it the enrolment challenge", async () => {
    const { login } = await signIn();

    expect(login.body.mfaEnrolmentRequired).toBe(true);
    expect(login.cookies.admin_mfa_challenge).toBeTruthy();
    expect(login.cookies.admin_access_token ?? "").toBe("");
  });

  it("still answers one message for a wrong password, and sets no challenge", async () => {
    const { row } = await signIn();
    const wrong = await post("/api/login-admin", { email: row.email, password: "not the password" });

    expect(wrong.response.status).toBe(401);
    expect(wrong.body.message).toMatch(/Invalid email or password/);
    expect(wrong.cookies.admin_mfa_challenge ?? "").toBe("");
  });
});

describe("verifying a code", () => {
  it("starts a session whose token carries the methods it proved", async () => {
    const secret = generateTotpSecret();
    const row = adminRow({ totpEnrolledAt: new Date(), totpSecretSealed: seal(secret) });
    const { login } = await signIn(row);

    const verify = await post(
      "/api/admin-mfa/verify",
      { code: currentCode(row) },
      `admin_mfa_challenge=${login.cookies.admin_mfa_challenge}`,
    );

    expect(verify.response.status).toBe(200);
    const access = jwt.decode(verify.cookies.admin_access_token) as any;
    expect(access).toMatchObject({ id: "admin-1", role: "admin", amr: ["pwd", "totp"] });
    const refresh = jwt.decode(verify.cookies.admin_refresh_token) as any;
    expect(refresh.amr).toEqual(["pwd", "totp"]);
    // The challenge is spent, and the browser is told to drop it.
    expect(verify.cookies.admin_mfa_challenge).toBe("");
  });

  it("refuses a wrong code and leaves no session behind", async () => {
    const secret = generateTotpSecret();
    const row = adminRow({ totpEnrolledAt: new Date(), totpSecretSealed: seal(secret) });
    const { login } = await signIn(row);

    const verify = await post(
      "/api/admin-mfa/verify",
      { code: "000000" },
      `admin_mfa_challenge=${login.cookies.admin_mfa_challenge}`,
    );

    expect(verify.response.status).toBe(400);
    expect(verify.body.code).toBe("MFA_CODE_WRONG");
    expect(verify.cookies.admin_access_token ?? "").toBe("");
  });

  it("retires the challenge after five wrong codes", async () => {
    const secret = generateTotpSecret();
    const row = adminRow({ totpEnrolledAt: new Date(), totpSecretSealed: seal(secret) });
    const { login } = await signIn(row);
    const cookie = `admin_mfa_challenge=${login.cookies.admin_mfa_challenge}`;

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const refused = await post("/api/admin-mfa/verify", { code: "000000" }, cookie);
      expect(refused.response.status).toBe(400);
    }
    const after = await post("/api/admin-mfa/verify", { code: currentCode(row) }, cookie);
    expect(after.response.status).toBe(401);
    expect(after.body.code).toBe("MFA_CHALLENGE_EXPIRED");
  });

  it("cannot be answered twice with the same challenge", async () => {
    const secret = generateTotpSecret();
    const row = adminRow({ totpEnrolledAt: new Date(), totpSecretSealed: seal(secret) });
    const { login } = await signIn(row);
    const cookie = `admin_mfa_challenge=${login.cookies.admin_mfa_challenge}`;

    const first = await post("/api/admin-mfa/verify", { code: currentCode(row) }, cookie);
    expect(first.response.status).toBe(200);

    // A new challenge would be a new password entry; the same one is spent.
    const second = await post("/api/admin-mfa/verify", { code: currentCode(row) }, cookie);
    expect(second.response.status).toBe(401);
  });

  it("refuses a code that has already been used, inside its own window", async () => {
    const secret = generateTotpSecret();
    const row = adminRow({ totpEnrolledAt: new Date(), totpSecretSealed: seal(secret) });
    double.setRows("users", [row]);
    const code = currentCode(row);

    const firstLogin = await post("/api/login-admin", { email: row.email, password: PASSWORD });
    const first = await post(
      "/api/admin-mfa/verify",
      { code },
      `admin_mfa_challenge=${firstLogin.cookies.admin_mfa_challenge}`,
    );
    expect(first.response.status).toBe(200);

    const secondLogin = await post("/api/login-admin", { email: row.email, password: PASSWORD });
    const replay = await post(
      "/api/admin-mfa/verify",
      { code },
      `admin_mfa_challenge=${secondLogin.cookies.admin_mfa_challenge}`,
    );
    expect(replay.response.status).toBe(401);
    expect(replay.body.code).toBe("MFA_CODE_REPLAYED");
  });
});

describe("a recovery code", () => {
  it("signs in once, is marked spent, and reports how many are left", async () => {
    const secret = generateTotpSecret();
    const row = adminRow({ totpEnrolledAt: new Date(), totpSecretSealed: seal(secret) });
    double.setRows("users", [row]);
    double.setRows("admin_recovery_codes", []);
    // The set an enrolment would have written: ten hashes, one of which is used below.
    const { generateRecoveryCodes, recoveryCodeHash, formatRecoveryCode } = require("../../packages/libs/auth/admin-mfa");
    const codes = generateRecoveryCodes();
    double.setRows(
      "admin_recovery_codes",
      codes.map((code: string, index: number) => ({
        id: `code-${index}`,
        userId: row.id,
        codeHash: recoveryCodeHash(code, row.id),
        createdAt: new Date(),
      })),
    );

    const login = await post("/api/login-admin", { email: row.email, password: PASSWORD });
    const used = await post(
      "/api/admin-mfa/recovery",
      { code: formatRecoveryCode(codes[0]) },
      `admin_mfa_challenge=${login.cookies.admin_mfa_challenge}`,
    );

    expect(used.response.status).toBe(200);
    expect(used.body.recoveryCodesLeft).toBe(9);
    const access = jwt.decode(used.cookies.admin_access_token) as any;
    expect(access.amr).toEqual(["pwd", "recovery"]);
    const spent = double.rows.admin_recovery_codes.find((code: any) => code.id === "code-0");
    expect(spent?.usedAt).toBeInstanceOf(Date);

    const again = await post("/api/login-admin", { email: row.email, password: PASSWORD });
    const second = await post(
      "/api/admin-mfa/recovery",
      { code: formatRecoveryCode(codes[0]) },
      `admin_mfa_challenge=${again.cookies.admin_mfa_challenge}`,
    );
    expect(second.response.status).toBe(400);
    expect(second.cookies.admin_access_token ?? "").toBe("");
  });
});

describe("enrolment", () => {
  it("shows a key that opens nothing until a code from it is confirmed", async () => {
    const { login } = await signIn();
    const cookie = `admin_mfa_challenge=${login.cookies.admin_mfa_challenge}`;

    const started = await post("/api/admin-mfa/enrol/start", {}, cookie);
    expect(started.response.status).toBe(200);
    expect(started.body.secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(started.body.otpauthUri).toMatch(/^otpauth:\/\/totp\/Bingo:/);
    // The secret is pending, and the account still has no factor.
    const pending = double.rows.users[0] as any;
    expect(pending.totpEnrolledAt ?? null).toBeNull();
    expect(openAdminSecret(pending.totpPendingSealed)).toBe(started.body.secret);

    const wrong = await post("/api/admin-mfa/enrol/confirm", { code: "000000" }, cookie);
    expect(wrong.response.status).toBe(400);
    expect((double.rows.users[0] as any).totpEnrolledAt ?? null).toBeNull();
    expect(wrong.cookies.admin_access_token ?? "").toBe("");
  });

  it("activates the key on a matching code, issues ten recovery codes and ends every older session", async () => {
    const { login } = await signIn();
    const cookie = `admin_mfa_challenge=${login.cookies.admin_mfa_challenge}`;
    const started = await post("/api/admin-mfa/enrol/start", {}, cookie);

    const code = hotpValue(base32Decode(started.body.secret), totpStepAt(Date.now()));
    const confirmed = await post("/api/admin-mfa/enrol/confirm", { code }, cookie);

    expect(confirmed.response.status).toBe(200);
    expect(confirmed.body.recoveryCodes).toHaveLength(10);
    const row = double.rows.users[0] as any;
    expect(row.totpEnrolledAt).toBeInstanceOf(Date);
    expect(row.totpPendingSealed).toBeNull();
    // The factor change is a session-generation change: nothing minted before it survives.
    expect(row.tokenVersion).toBe(1);
    expect(double.rows.admin_recovery_codes).toHaveLength(10);

    const access = jwt.decode(confirmed.cookies.admin_access_token) as any;
    expect(access).toMatchObject({ amr: ["pwd", "totp"], tv: 1 });
  });

  it("refuses to start a second enrolment on an account that already has one", async () => {
    const secret = generateTotpSecret();
    const row = adminRow({ totpEnrolledAt: new Date(), totpSecretSealed: seal(secret) });
    double.setRows("users", [row]);
    // The enrolment challenge is only issued to an account with no factor, so this is the
    // request a hand-crafted cookie would make.
    const { issueMfaChallenge } = require("../../apps/auth-service/src/utils/mfa-challenge");
    const challenge = await issueMfaChallenge({ userId: row.id, purpose: "enrol", tokenVersion: 0 });

    const started = await post("/api/admin-mfa/enrol/start", {}, `admin_mfa_challenge=${challenge}`);
    expect(started.response.status).toBe(409);
    expect(started.body.code).toBe("MFA_ALREADY_ENROLLED");
    expect(started.body.secret).toBeUndefined();
  });
});

/** The sealed form the enrolment writes, without going through the route. */
function seal(secret: string): string {
  const { sealAdminSecret } = require("../../packages/libs/auth/secret-box");
  return sealAdminSecret(secret);
}
