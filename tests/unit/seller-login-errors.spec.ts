// Both ways a seller login can fail must look the same from outside. A wrong
// password answered 400 (ValidationError) while an unknown email answered 401
// (AuthError), so the status code told the caller which addresses have accounts.
jest.mock("stripe", () => class StripeMock {}, { virtual: true });
jest.mock("bcryptjs", () => ({
  __esModule: true,
  default: { compare: jest.fn(), hash: jest.fn() },
  compare: jest.fn(),
  hash: jest.fn(),
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    sellers: { findUnique: jest.fn(), update: jest.fn() },
    users: { findUnique: jest.fn(), update: jest.fn() },
  },
}));
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), set: jest.fn(), del: jest.fn(), incr: jest.fn(), expire: jest.fn(), ttl: jest.fn() },
}));
jest.mock("@packages/mail", () => ({ sendEmail: jest.fn() }));
jest.mock("@packages/libs/logs/structured-logger", () => ({
  createLogger: () => ({ info: jest.fn(), warn: jest.fn(), warning: jest.fn(), error: jest.fn(), debug: jest.fn() }),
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
    db.sellers.findUnique.mockResolvedValue(null);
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
