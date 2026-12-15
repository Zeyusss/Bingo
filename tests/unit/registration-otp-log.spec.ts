// The registration route logs a call to the mail service, and an operator reading
// an OTP abuse incident reads those lines as mails that went out. A send refused
// because the address already holds a live code makes no call at all, so the log
// claimed a mail nobody received and left no trace of the refusal itself.
const store = new Map<string, string>();
const expiresAt = new Map<string, number>();
let nowMs = Date.now();
const now = () => nowMs;

const isLive = (k: string) => {
  const at = expiresAt.get(k);
  if (at !== undefined && at <= now()) {
    store.delete(k);
    expiresAt.delete(k);
    return false;
  }
  return store.has(k);
};

jest.mock("@packages/libs/redis", () => ({
  __esModule: true,
  default: {
    get: jest.fn(async (k: string) => (isLive(k) ? store.get(k) ?? null : null)),
    set: jest.fn(async (k: string, v: unknown, ...args: unknown[]) => {
      const options = args.map((a) => String(a).toUpperCase());
      if (options.includes("NX") && isLive(k)) return null;
      store.set(k, String(v));
      const ex = options.indexOf("EX");
      if (ex >= 0) expiresAt.set(k, now() + Number(args[ex + 1]) * 1000);
      else expiresAt.delete(k);
      return "OK";
    }),
    incr: jest.fn(async (k: string) => {
      const next = Number((isLive(k) ? store.get(k) : undefined) ?? 0) + 1;
      store.set(k, String(next));
      return next;
    }),
    ttl: jest.fn(async (k: string) => {
      const at = expiresAt.get(k);
      if (at === undefined) return store.has(k) ? -1 : -2;
      return Math.max(0, Math.ceil((at - now()) / 1000));
    }),
    expire: jest.fn(async (k: string, seconds: number) => {
      if (store.has(k)) expiresAt.set(k, now() + Number(seconds) * 1000);
      return 1;
    }),
    del: jest.fn(async (...keys: string[]) => {
      let n = 0;
      for (const k of keys) {
        if (store.delete(k)) {
          expiresAt.delete(k);
          n++;
        }
      }
      return n;
    }),
  },
}));

const db = {
  users: { findFirst: jest.fn(), findUnique: jest.fn(), findMany: jest.fn(), create: jest.fn() },
  sellers: { findFirst: jest.fn(), findUnique: jest.fn(), findMany: jest.fn() },
};
jest.mock("@packages/libs/prisma", () => ({ __esModule: true, default: db }));

jest.mock("@packages/mail", () => ({ sendEmail: jest.fn().mockResolvedValue(true) }));

// The request logger this route writes to. Hoisted as mockRequestLog so the
// factory below may reach it.
const mockRequestLog = {
  info: jest.fn(),
  warning: jest.fn(),
  success: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
  dbQuery: jest.fn(),
  externalApiCall: jest.fn(),
};
jest.mock("../../apps/auth-service/src/controllers/auth/shared", () => ({
  __esModule: true,
  logger: { forRequest: () => mockRequestLog, info: jest.fn(), error: jest.fn() },
  stripe: {},
}));

import { sendEmail } from "@packages/mail";
import { userRegistration } from "../../apps/auth-service/src/controllers/auth/user-auth";

const email = "buyer@example.com";

const signUp = async (ip: string) => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  const next = jest.fn();
  await userRegistration(
    {
      body: { email, name: "A", phone: "+201012345678", password: "Passw0rd1" },
      ip,
      headers: {},
    } as any,
    res,
    next,
  );
  return { res, next };
};

beforeEach(() => {
  store.clear();
  expiresAt.clear();
  nowMs = Date.now();
  jest.clearAllMocks();
  db.users.findMany.mockResolvedValue([]);
});

it("records no external call for a send that was refused", async () => {
  const first = await signUp("1.2.3.4");
  expect(first.next).not.toHaveBeenCalled();
  expect(sendEmail).toHaveBeenCalledTimes(1);
  expect(mockRequestLog.externalApiCall).toHaveBeenCalledTimes(1);

  // Another caller, same address, while the first mail is still in flight: the slot is
  // in the claimed state, not the mailed one, so this request mails nothing. That is the
  // one state where a send is refused now - a mailed code is re-mailed to its owner
  // instead, which is a mail that went out and belongs in the log.
  for (const key of [...store.keys()]) {
    if (key.startsWith("otp_mailed:")) store.delete(key);
  }
  const second = await signUp("5.6.7.8");

  expect(sendEmail).toHaveBeenCalledTimes(1);
  // Nothing was called, so nothing may be recorded as called.
  expect(mockRequestLog.externalApiCall).toHaveBeenCalledTimes(1);
  // The refusal is on the record in its own line, and the send's success line is
  // not written for a mail that did not go out.
  expect(mockRequestLog.info).toHaveBeenCalledWith(
    expect.stringMatching(/already holds a live code/),
    expect.anything(),
  );
  expect(mockRequestLog.success).toHaveBeenCalledTimes(1);
  // The answer is the one a real registration gets, byte for byte.
  expect(second.res.status.mock.calls[0][0]).toBe(200);
  expect(second.res.json.mock.calls[0][0]).toEqual(first.res.json.mock.calls[0][0]);
  expect(second.next).not.toHaveBeenCalled();
});

it("records the external call and the success line for a send that happened", async () => {
  await signUp("1.2.3.4");

  expect(mockRequestLog.externalApiCall).toHaveBeenCalledWith(
    "email-service",
    "/send-otp",
    expect.any(Number),
    200,
    expect.anything(),
  );
  expect(mockRequestLog.success).toHaveBeenCalledTimes(1);
  expect(mockRequestLog.info).not.toHaveBeenCalledWith(
    expect.stringMatching(/already holds a live code/),
    expect.anything(),
  );
});
