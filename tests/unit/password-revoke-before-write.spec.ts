// A password change only ends a session if the refresh tokens are gone before the
// new password lands. The order in these handlers was the other way round: the
// password and the token-version bump were written first and the refresh tokens
// revoked afterwards, so a revoke that failed - Redis unreachable, a scan that
// errors - answered with an error while the password was already changed and
// every refresh token was still live. A refresh token mints an access token
// carrying the *current* version, so the session that was supposed to die came
// straight back, bump included.
//
// The first case in each pair asserts nothing is written when the revoke fails.
// The second asserts the revoke happens before the write. Both fail on the old
// order.

const mockOrder: string[] = [];

jest.mock("@packages/libs/auth/session-revocation", () => ({
  __esModule: true,
  markSessionsRevoked: jest.fn().mockResolvedValue(undefined),
}));

jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: {
    scan: jest.fn(async () => {
      mockOrder.push("revoke");
      return ["0", []];
    }),
    del: jest.fn(async () => 0),
  },
}));

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    users: { findUnique: jest.fn(), update: jest.fn() },
    sellers: { findUnique: jest.fn(), update: jest.fn() },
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
  run: () => Promise<unknown>;
}[] = [
  {
    name: "userResetPassword",
    table: "users",
    account: { id: "u1", password: "old", tokenVersion: 2 },
    compare: false,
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
  rds.scan.mockReset();
  rds.scan.mockImplementation(async () => {
    mockOrder.push("revoke");
    return ["0", []];
  });
  db.users.update.mockImplementation(async () => {
    mockOrder.push("update");
    return {};
  });
  db.sellers.update.mockImplementation(async () => {
    mockOrder.push("update");
    return {};
  });
});

describe.each(CASES)("$name", (c) => {
  it("writes nothing when the existing sessions cannot be ended", async () => {
    rds.scan.mockRejectedValueOnce(new Error("redis unreachable"));
    db[c.table].findUnique.mockResolvedValue(c.account);
    (bcrypt.compare as jest.Mock).mockResolvedValue(c.compare);

    await c.run();

    expect(db[c.table].update).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
    const error = next.mock.calls[0][0];
    expect(error.statusCode).toBe(503);
    expect(error.code).toBe("SESSIONS_NOT_ENDED");
  });

  it("ends the sessions before it writes the new password", async () => {
    db[c.table].findUnique.mockResolvedValue(c.account);
    (bcrypt.compare as jest.Mock).mockResolvedValue(c.compare);

    await c.run();

    expect(db[c.table].update).toHaveBeenCalledTimes(1);
    expect(mockOrder).toEqual(["revoke", "update"]);
  });
});
