// Both ways a seller login can fail must look the same from outside. A wrong
// password answered 400 (ValidationError) while an unknown email answered 401
// (AuthError), so the status code told the caller which addresses have accounts.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("bcryptjs", () => ({
  __esModule: true,
  default: { compare: jest.fn(), hash: jest.fn(), getRounds: jest.fn() },
  compare: jest.fn(),
  hash: jest.fn(),
  getRounds: jest.fn(),
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    sellers: { findFirst: jest.fn(), findUnique: jest.fn(), findMany: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
    users: { findFirst: jest.fn(), findUnique: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
  },
}));
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), set: jest.fn(), del: jest.fn(), incr: jest.fn(), expire: jest.fn(), ttl: jest.fn() },
}));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
}));
jest.mock("@packages/libs/validation/country", () => ({ validateCountry: jest.fn(), isSupportedCountry: jest.fn(() => true) }));

import bcrypt from "bcryptjs";
import prisma from "@packages/libs/prisma";
import { loginSeller } from "../../apps/auth-service/src/controllers/auth/seller";

const db = prisma as any;
const compare = bcrypt.compare as unknown as jest.Mock;

const run = async (email: string, password: string) => {
  const next = jest.fn();
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  // The success path clears and sets cookies; without these a login that gets
  // all the way there would throw on the response mock instead.
  res.clearCookie = jest.fn().mockReturnValue(res);
  res.cookie = jest.fn().mockReturnValue(res);
  await loginSeller({ body: { email, password } } as any, res, next);
  return { next, res };
};

const statusOf = (next: jest.Mock) => {
  const error = next.mock.calls[0]?.[0];
  return error ? (error.statusCode ?? error.status ?? error.constructor?.name) : `no error, res ${200}`;
};

describe("seller login failures", () => {
  beforeEach(() => jest.clearAllMocks());

  it("answers an unknown email and a wrong password the same way", async () => {
    // no seller with this address
    db.sellers.findMany.mockResolvedValue([]);
    compare.mockResolvedValue(false);
    const unknown = await run("nobody@example.test", "whatever");

    // the seller exists but the password is wrong
    db.sellers.findUnique.mockResolvedValue({
      id: "seller-1",
      email: "seller@example.test",
      password: "$2b$10$hash",
      isBlocked: false,
      isDeleted: false,
    });
    compare.mockResolvedValue(false);
    const wrong = await run("seller@example.test", "wrong");

    expect(statusOf(wrong.next)).toBe(statusOf(unknown.next));
    expect(statusOf(unknown.next)).toBe(401);
    expect(wrong.next.mock.calls[0][0].message).toBe(unknown.next.mock.calls[0][0].message);
    expect(wrong.res.status).not.toHaveBeenCalled();
  });
});

describe("rehashing the stored hash at the shared cost", () => {
  const stored = "$2b$12$oldhash";
  const sellerRow = {
    id: "seller-1",
    email: "seller@example.test",
    password: stored,
    isBlocked: false,
    isDeleted: false,
    tokenVersion: 0,
  };

  beforeEach(() => {
    jest.clearAllMocks();
    // Reaching the success path signs tokens, which needs the secrets the service
    // reads at call time.
    process.env.ACCESS_TOKEN_SECRET = "test-secret";
    process.env.REFRESH_TOKEN_SECRET = "test-refresh-secret";
    (bcrypt as any).getRounds.mockReturnValue(12);
    (bcrypt as any).hash.mockResolvedValue("$2b$10$newhash");
    compare.mockResolvedValue(true);
  });

  it("writes only while the row still holds the hash it checked", async () => {
    db.sellers.findMany.mockResolvedValue([sellerRow]);

    const { res } = await run("seller@example.test", "Correct1!");

    expect(res.status).toHaveBeenCalledWith(200);
    // The password column in the where is the guard: a password change that
    // landed between the read and this write makes the update match nothing,
    // instead of putting the old password back.
    expect(db.sellers.updateMany).toHaveBeenCalledWith({
      where: { id: "seller-1", password: stored },
      data: { password: "$2b$10$newhash" },
    });
  });

  it("writes nothing for an account that is not being let in", async () => {
    db.sellers.findMany.mockResolvedValue([{ ...sellerRow, isBlocked: true }]);

    const { res } = await run("seller@example.test", "Correct1!");

    expect(res.status).toHaveBeenCalledWith(403);
    expect(db.sellers.updateMany).not.toHaveBeenCalled();
    expect((bcrypt as any).hash).not.toHaveBeenCalled();
  });
});
