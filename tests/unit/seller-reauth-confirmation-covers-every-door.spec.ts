// The reply the password check gives names the class the seller confirmed, and nothing beyond it.
//
// POST /re-auth-seller writes one marker per session and per class
// (packages/libs/auth/recent-reauth.ts). The reply used to say "you can change your payout
// details for the next 15 minutes" whichever door asked, so a seller who confirmed to mark a
// parcel delivered was told they had unlocked a payout change. The reply is the thing a seller
// actually reads after typing their password, so this drives the handler rather than reading a
// constant beside it, and it reads the two classes apart: each reply names its own class and
// says nothing about the other.
//
// The class arrives from the browser, in the body, taken from the 403 that opened the prompt. A
// confirmation that names none, or names one this deployment does not know, is refused rather
// than recorded - the reason is in the handler and repeated here, because a default would write
// a key nothing reads and leave the seller confirming forever.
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
import {
  REAUTH_SCOPES,
  RECENT_AUTH_TTL_SECONDS,
  ReauthScope,
} from "@packages/libs/auth/recent-reauth";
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

// A seller session that proved the right password, confirming for one class of action.
const confirm = async (scope: unknown) => {
  const refresh = jwt.sign({ id: "seller-1", role: "seller", jti: "j1", tv: 0 }, SECRET);
  db.sellers.findUnique.mockResolvedValue({ id: "seller-1", password: "stored-hash" });
  const res = makeRes();
  await reAuthSeller(
    {
      seller: { id: "seller-1" },
      cookies: { seller_refresh_token: refresh },
      body: { password: "correct horse battery staple", scope },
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

it("confirms a payout change in the words of that action, and says nothing about a delivery", async () => {
  const res = await confirm("payout_destination");
  expect(next).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(200);

  const message: string = res.json.mock.calls[0][0].message;
  expect(message).toContain("15 minutes");
  expect(message).toContain("where this shop's money is sent");
  // The claim the old reply made to every door.
  expect(message).not.toContain("payout details");
  // And the other class, which this confirmation did not unlock.
  expect(message).not.toContain("delivered");
  expect(message).not.toContain("never collected");
});

it("confirms the order steps in their own words, and says nothing about where money is sent", async () => {
  const res = await confirm("order_money");
  const message: string = res.json.mock.calls[0][0].message;

  expect(message).toContain("15 minutes");
  expect(message).toContain("mark an order delivered");
  expect(message).toContain("never collected");
  // The boundary, stated by the reply rather than left to the seller to discover when the
  // payout screen asks again.
  expect(message).not.toContain("where this shop's money is sent");
});

it("refuses a confirmation that names no class, and records nothing", async () => {
  const res = await confirm(undefined);

  expect(res.status).toHaveBeenCalledWith(400);
  const body = res.json.mock.calls[0][0];
  expect(body.code).toBe("REAUTH_SCOPE_REQUIRED");
  // The only way a browser sends none is a build that predates the class: the sentence has to
  // tell it what to do, or the seller types the password again into the same refusal.
  expect(body.message).toContain("Reload");
  // Nothing was written: a marker for no class is a marker nothing reads, and the seller would
  // be refused on the replay however many times they confirmed.
  expect(redisSet).not.toHaveBeenCalled();
  expect(next).not.toHaveBeenCalled();
});

it("refuses a class this deployment does not know, rather than recording it", async () => {
  const res = await confirm("everything");

  expect(res.status).toHaveBeenCalledWith(400);
  expect(res.json.mock.calls[0][0].code).toBe("REAUTH_SCOPE_REQUIRED");
  expect(redisSet).not.toHaveBeenCalled();
});

it("writes the marker for the class it was asked for, with the window the reply names", async () => {
  for (const scope of REAUTH_SCOPES) {
    jest.clearAllMocks();
    await confirm(scope as ReauthScope);
    expect(redisSet).toHaveBeenCalledWith(
      `recent-auth:seller:seller-1:j1:${scope}`,
      expect.any(String),
      "EX",
      RECENT_AUTH_TTL_SECONDS,
    );
  }
});
