// A password change only ends a session if the refresh tokens are gone before the
// new password lands. The order in these handlers was the other way round: the
// password and the token-version bump were written first and the refresh tokens
// revoked afterwards, so a revoke that failed - Redis unreachable, a scan that
// errors - answered with an error while the password was already changed and
// every refresh token was still live. A refresh token mints an access token
// carrying the *current* version, so the session that was supposed to die came
// straight back, bump included.
//
// The cases below pin the four things that make the change hold: nothing is
// written when the revoke fails, the revoke is awaited before the write, the
// revoke runs before it, and a refresh key a login created while the handler was
// writing is gone when the handler returns.

const mockOrder: string[] = [];
const mockLiveKeys = new Set<string>();

jest.mock("@packages/libs/auth/session-revocation", () => ({
  __esModule: true,
  markSessionsRevoked: jest.fn().mockResolvedValue(undefined),
}));

jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: {
    scan: jest.fn(),
    del: jest.fn(),
  },
}));

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    users: { findFirst: jest.fn(), findUnique: jest.fn(), findMany: jest.fn(), update: jest.fn() },
    sellers: { findFirst: jest.fn(), findUnique: jest.fn(), findMany: jest.fn(), update: jest.fn() },
  },
}));

jest.mock("../../apps/auth-service/src/utils/auth.helper", () => ({
  validatePasswordStrength: jest.fn(),
  handleForgetPassword: jest.fn(),
  verifyForgetPasswordOtp: jest.fn(),
  isPasswordResetAllowed: jest.fn().mockResolvedValue(true),
  consumePasswordResetGrant: jest.fn().mockResolvedValue(undefined),
  sendPasswordChangedEmail: jest.fn().mockResolvedValue(undefined),
}));

jest.mock("bcryptjs", () => ({
  __esModule: true,
  default: {
    compare: jest.fn(),
    hash: jest.fn().mockResolvedValue("hashed"),
    getRounds: jest.fn().mockReturnValue(10),
  },
  compare: jest.fn(),
  hash: jest.fn().mockResolvedValue("hashed"),
  getRounds: jest.fn().mockReturnValue(10),
}));

import bcrypt from "bcryptjs";
import redis from "@packages/libs/redis";
import prisma from "@packages/libs/prisma";
import {
  userResetPassword,
  sellerResetPassword,
  updateUserPassword,
  updateSellerPassword,
} from "../../apps/auth-service/src/controllers/auth/password";

const db = prisma as any;
const rds = redis as any;
const next = jest.fn();

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};

const CASES: {
  name: string;
  table: "users" | "sellers";
  account: any;
  compare: boolean;
  strayKey: string;
  run: () => Promise<unknown>;
}[] = [
  {
    name: "userResetPassword",
    table: "users",
    account: { id: "u1", password: "old", tokenVersion: 2 },
    compare: false,
    strayKey: "refresh:user:u1:stray",
    run: () =>
      userResetPassword(
        { body: { email: "e@x.com", newPassword: "N3wpass!!" } } as any,
        makeRes(),
        next,
      ),
  },
  {
    name: "sellerResetPassword",
    table: "sellers",
    account: { id: "s1", password: "old", tokenVersion: 2 },
    compare: false,
    strayKey: "refresh:seller:s1:stray",
    run: () =>
      sellerResetPassword(
        { body: { email: "s@x.com", newPassword: "N3wpass!!" } } as any,
        makeRes(),
        next,
      ),
  },
  {
    name: "updateUserPassword",
    table: "users",
    account: { id: "u9", password: "old", tokenVersion: 2 },
    compare: true,
    strayKey: "refresh:user:u9:stray",
    run: () =>
      updateUserPassword(
        {
          user: { id: "u9" },
          body: {
            currentPassword: "Oldpass1",
            newPassword: "N3wpass!!",
            confirmPassword: "N3wpass!!",
          },
        } as any,
        makeRes(),
        next,
      ),
  },
  {
    name: "updateSellerPassword",
    table: "sellers",
    account: { id: "s9", password: "old", tokenVersion: 2 },
    compare: true,
    strayKey: "refresh:seller:s9:stray",
    run: () =>
      updateSellerPassword(
        {
          seller: { id: "s9" },
          body: {
            currentPassword: "Oldpass1",
            newPassword: "N3wpass!!",
            confirmPassword: "N3wpass!!",
          },
        } as any,
        makeRes(),
        next,
      ),
  },
];

beforeEach(() => {
  jest.clearAllMocks();
  mockOrder.length = 0;
  mockLiveKeys.clear();
  rds.scan.mockReset();
  rds.scan.mockImplementation(async (_cursor: string, _m: string, pattern: string) => {
    mockOrder.push("revoke");
    const prefix = pattern.slice(0, -1); // drop the trailing *
    return ["0", [...mockLiveKeys].filter((key) => key.startsWith(prefix))];
  });
  rds.del.mockReset();
  rds.del.mockImplementation(async (...keys: string[]) => {
    keys.forEach((key) => mockLiveKeys.delete(key));
    return keys.length;
  });
  for (const table of ["users", "sellers"] as const) {
    db[table].update.mockReset();
    db[table].update.mockImplementation(async () => {
      mockOrder.push("update");
      return {};
    });
  }
});

describe.each(CASES)("$name", (c) => {
  it("writes nothing when the existing sessions cannot be ended", async () => {
    rds.scan.mockRejectedValueOnce(new Error("redis unreachable"));
    // The reset handlers resolve the address case-insensitively; the change handlers read the row by id.
    db[c.table].findMany.mockResolvedValue([c.account]);
    db[c.table].findUnique.mockResolvedValue(c.account);
    (bcrypt.compare as jest.Mock).mockResolvedValue(c.compare);

    await c.run();

    expect(db[c.table].update).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
    const error = next.mock.calls[0][0];
    expect(error.statusCode).toBe(503);
    expect(error.code).toBe("SESSIONS_NOT_ENDED");
  });

  it("ends the sessions before it writes the new password, and again after", async () => {
    // The reset handlers resolve the address case-insensitively; the change handlers read the row by id.
    db[c.table].findMany.mockResolvedValue([c.account]);
    db[c.table].findUnique.mockResolvedValue(c.account);
    (bcrypt.compare as jest.Mock).mockResolvedValue(c.compare);

    await c.run();

    expect(db[c.table].update).toHaveBeenCalledTimes(1);
    expect(mockOrder).toEqual(["revoke", "update", "revoke"]);
  });

  it("waits for the revoke before it writes anything", async () => {
    let release!: () => void;
    const pending = new Promise<string[]>((resolve) => {
      release = () => resolve(["0", []]);
    });
    rds.scan.mockImplementationOnce(() => {
      mockOrder.push("revoke");
      return pending;
    });
    // The reset handlers resolve the address case-insensitively; the change handlers read the row by id.
    db[c.table].findMany.mockResolvedValue([c.account]);
    db[c.table].findUnique.mockResolvedValue(c.account);
    (bcrypt.compare as jest.Mock).mockResolvedValue(c.compare);

    const running = c.run();
    // Give the handler every chance to run past an un-awaited revoke: if the
    // call is not awaited it reaches the write on the first tick.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(db[c.table].update).not.toHaveBeenCalled();

    release();
    await running;
    expect(db[c.table].update).toHaveBeenCalledTimes(1);
  });

  it("ends a session that a login created while the password was being written", async () => {
    // The reset handlers resolve the address case-insensitively; the change handlers read the row by id.
    db[c.table].findMany.mockResolvedValue([c.account]);
    db[c.table].findUnique.mockResolvedValue(c.account);
    (bcrypt.compare as jest.Mock).mockResolvedValue(c.compare);
    // The login lands between the revoke and the write, so the first scan has
    // already passed this key. After the bump it would mint tokens carrying the
    // new version and the session would survive the change.
    db[c.table].update.mockImplementation(async () => {
      mockOrder.push("update");
      mockLiveKeys.add(c.strayKey);
      return {};
    });

    await c.run();

    expect(mockLiveKeys.has(c.strayKey)).toBe(false);
    expect(mockOrder).toEqual(["revoke", "update", "revoke"]);
  });
});
