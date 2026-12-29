// The reply the password check gives names every action the marker it just wrote unlocks.
//
// POST /re-auth-seller writes one per-session marker (packages/libs/auth/recent-reauth.ts) and
// that marker is what six seller doors read: four that move where the money goes, and two order
// steps that move it (marking an order delivered, closing one as never collected). The reply
// used to say "you can change your payout details for the next 15 minutes", which was true and
// narrower than the marker: a seller who confirmed to mark a parcel delivered was told they had
// unlocked a payout change, and one who confirmed on a payout door was not told about the
// delivery step at all. This drives the handler, so the sentence is read where the seller reads
// it rather than from a constant beside it.
jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: { get: jest.fn(), set: jest.fn(async () => "OK"), del: jest.fn() },
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    users: { findUnique: jest.fn() },
    sellers: { findUnique: jest.fn() },
  },
}));
jest.mock("../../apps/auth-service/src/utils/auth.helper", () => ({
  validatePasswordStrength: jest.fn(),
  handleForgetPassword: jest.fn(),
  verifyForgetPasswordOtp: jest.fn(),
  isPasswordResetAllowed: jest.fn(),
  consumePasswordResetGrant: jest.fn(),
  sendPasswordChangedEmail: jest.fn(),
}));
jest.mock("bcryptjs", () => ({
  __esModule: true,
  default: { compare: jest.fn(async () => true), hash: jest.fn(async () => "hashed") },
}));

import jwt from "jsonwebtoken";
import redis from "@packages/libs/redis";
import prisma from "@packages/libs/prisma";
import { RECENT_AUTH_TTL_SECONDS } from "@packages/libs/auth/recent-reauth";
import { reAuthSeller } from "../../apps/auth-service/src/controllers/auth/password";

const SECRET = "test-refresh-secret";
const db = prisma as any;
const redisSet = redis.set as jest.Mock;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
};
const next = jest.fn();

// A seller session that proved the right password, driven through the handler.
const confirm = async () => {
  const refresh = jwt.sign(
    { id: "seller-1", role: "seller", jti: "j1", tv: 0 },
    SECRET,
  );
  db.sellers.findUnique.mockResolvedValue({ id: "seller-1", password: "stored-hash" });
  const res = makeRes();
  await reAuthSeller(
    {
      seller: { id: "seller-1" },
      cookies: { seller_refresh_token: refresh },
      body: { password: "correct horse battery staple" },
    } as any,
    res,
    next,
  );
  return res;
};

beforeEach(() => {
  jest.clearAllMocks();
  process.env.REFRESH_TOKEN_SECRET = SECRET;
});

it("confirms the marker and names every action it unlocks, not just a payout change", async () => {
  const res = await confirm();
  expect(next).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(200);

  const message: string = res.json.mock.calls[0][0].message;
  // The window.
  expect(message).toContain("15 minutes");
  // Group one: where the money goes.
  expect(message).toContain("where this shop's money is sent");
  // Group two: the two order steps the same marker gates.
  expect(message).toContain("delivered");
  expect(message).toContain("never collected");
  // The narrow claim the old reply made.
  expect(message).not.toContain("payout details");
});

it("still writes the marker the reply describes, with the window the reply names", async () => {
  await confirm();
  // A sentence about a marker is only true if the marker was written: the key is the session's,
  // and the life is the fifteen minutes the reply promises.
  expect(redisSet).toHaveBeenCalledWith(
    "recent-auth:seller:seller-1:j1",
    expect.any(String),
    "EX",
    RECENT_AUTH_TTL_SECONDS,
  );
});
