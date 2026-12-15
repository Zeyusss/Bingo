// Password change and reset end every existing session of the account.
const liveKeys = new Set<string>();

jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: {
    scan: jest.fn(async (cursor: string, _m: string, pattern: string) => {
      const prefix = pattern.slice(0, -1); // drop the trailing *
      const keys = [...liveKeys].filter((k) => k.startsWith(prefix));
      return ["0", cursor === "0" ? keys : []];
    }),
    del: jest.fn(async (...keys: string[]) => {
      keys.forEach((k) => liveKeys.delete(k));
      return keys.length;
    }),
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
}));
jest.mock("bcryptjs", () => ({
  compare: jest.fn().mockResolvedValue(false),
  hash: jest.fn().mockResolvedValue("hashed"),
}));

import bcrypt from "bcryptjs";
import redis from "@packages/libs/redis";
import prisma from "@packages/libs/prisma";
import { revokeAllRefreshTokens } from "../../apps/auth-service/src/utils/refresh-tokens";
import {
  userResetPassword,
  sellerResetPassword,
  updateUserPassword,
} from "../../apps/auth-service/src/controllers/auth/password";

const db = prisma as any;
const rds = redis as any;
const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};
const next = jest.fn();

beforeEach(() => {
  jest.clearAllMocks();
  liveKeys.clear();
  db.users.update.mockResolvedValue({});
  db.sellers.update.mockResolvedValue({});
});

it("revokeAllRefreshTokens deletes only this account's keys", async () => {
  liveKeys.add("refresh:user:u1:a");
  liveKeys.add("refresh:user:u1:b");
  liveKeys.add("refresh:user:u2:c");
  liveKeys.add("refresh:seller:u1:d");
  await revokeAllRefreshTokens("user", "u1");
  expect([...liveKeys].sort()).toEqual(["refresh:seller:u1:d", "refresh:user:u2:c"]);
});

it("userResetPassword ends all user sessions", async () => {
  db.users.findMany.mockResolvedValue([{ id: "u1", password: "old" }]);
  liveKeys.add("refresh:user:u1:a");
  await userResetPassword(
    { body: { email: "e@x.com", newPassword: "N3wpass!!" } } as any,
    makeRes(),
    next,
  );
  expect(rds.scan).toHaveBeenCalledWith("0", "MATCH", "refresh:user:u1:*", "COUNT", 100);
  expect(liveKeys.size).toBe(0);
  // the bump is the store's increment, so it cannot be lost between two changes
  // that read the same row; the effect on the stored number and on a live session
  // is driven end to end in token-version-bump-atomic.spec.ts
  expect(db.users.update.mock.calls[0][0].data.tokenVersion).toEqual({ increment: 1 });
});

it("a reset or change asks the store for the next version rather than computing it", async () => {
  db.users.findMany.mockResolvedValue([{ id: "u1", password: "old", tokenVersion: 4 }]);
  await userResetPassword({ body: { email: "e@x.com", newPassword: "N3wpass!!" } } as any, makeRes(), next);
  expect(db.users.update.mock.calls[0][0].data.tokenVersion).toEqual({ increment: 1 });
  db.sellers.findMany.mockResolvedValue([{ id: "s1", password: "old", tokenVersion: 1 }]);
  await sellerResetPassword({ body: { email: "s@x.com", newPassword: "N3wpass!!" } } as any, makeRes(), next);
  expect(db.sellers.update.mock.calls[0][0].data.tokenVersion).toEqual({ increment: 1 });
});

it("sellerResetPassword ends all seller sessions", async () => {
  db.sellers.findMany.mockResolvedValue([{ id: "s1", password: "old" }]);
  liveKeys.add("refresh:seller:s1:a");
  await sellerResetPassword(
    { body: { email: "s@x.com", newPassword: "N3wpass!!" } } as any,
    makeRes(),
    next,
  );
  expect(liveKeys.size).toBe(0);
});

it("updateUserPassword ends all sessions of that user", async () => {
  (bcrypt.compare as jest.Mock).mockResolvedValueOnce(true); // current password ok
  // updateUserPassword reads its own row by id, which is still a unique lookup.
  db.users.findUnique.mockResolvedValue({ id: "u9", password: "old" });
  liveKeys.add("refresh:user:u9:a");
  liveKeys.add("refresh:user:u9:b");
  await updateUserPassword(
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
  );
  expect(liveKeys.size).toBe(0);
});
