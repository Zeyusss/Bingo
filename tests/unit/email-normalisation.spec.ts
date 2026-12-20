// An email address is an identifier, so its case and its surrounding space are not part of it.
//
// The admin row is written lowercased by scripts/lib/create-admin.js, and the login lookup used
// to query with whatever was typed - so an admin created by that script could not sign in with a
// capital. The buyer and seller logins were the same lookup with the same defect, and the buyer
// and seller registrations stored the address as typed, so the read side could not simply be
// lowercased without locking out everyone who had registered with a capital.
//
// This file holds the read side's proof: one insensitive query reaches a row in any spelling, a
// row written before this landed is reachable to someone who types the address the ordinary way,
// an address that matches two rows is refused rather than resolved, a convergence write that
// fails never fails a login, the one helper is what every identifier site calls, and the OTP
// cooldown counts one address once however it is typed.
// loginAdmin now ends the password step with a challenge instead of a session, and signing
// that challenge needs the access secret. The case is about the address lookup, not about
// what the sign-in leaves in the browser.
process.env.ACCESS_TOKEN_SECRET = process.env.ACCESS_TOKEN_SECRET || "test-access-token-secret";

const store = new Map<string, string>();
const expiresAt = new Map<string, number>();

const isLive = (k: string) => {
  const at = expiresAt.get(k);
  if (at !== undefined && at <= Date.now()) {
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
      // NX on a live key is the one case that answers without writing.
      if (options.includes("NX") && isLive(k)) return null;
      store.set(k, String(v));
      const ex = options.indexOf("EX");
      if (ex >= 0) expiresAt.set(k, Date.now() + Number(args[ex + 1]) * 1000);
      else expiresAt.delete(k);
      return "OK";
    }),
    incr: jest.fn(async (k: string) => {
      const next = Number((isLive(k) ? store.get(k) : undefined) ?? 0) + 1;
      store.set(k, String(next));
      return next;
    }),
    expire: jest.fn(async (k: string, seconds: number) => {
      if (store.has(k)) expiresAt.set(k, Date.now() + Number(seconds) * 1000);
      return 1;
    }),
    ttl: jest.fn(async (k: string) => {
      const at = expiresAt.get(k);
      if (at === undefined) return store.has(k) ? -1 : -2;
      return Math.max(0, Math.ceil((at - Date.now()) / 1000));
    }),
    // The one script the helper runs: give the slot back only while it still holds the value
    // this call wrote. It does not run Lua; it applies that one comparison.
    eval: jest.fn(async (_s: string, _n: number, key: string, value: string) => {
      if (!isLive(key) || store.get(key) !== String(value)) return 0;
      store.delete(key);
      expiresAt.delete(key);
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
    __keys: () => [...store.keys()],
  },
}));
jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    users: {
      findFirst: jest.fn(),
      findMany: jest.fn(),
      updateMany: jest.fn(),
      update: jest.fn(),
      create: jest.fn(),
    },
    sellers: {
      findFirst: jest.fn(),
      findMany: jest.fn(),
      updateMany: jest.fn(),
      update: jest.fn(),
      create: jest.fn(),
    },
  },
}));
jest.mock("@packages/mail", () => ({
  sendEmail: jest.fn().mockResolvedValue(true),
}));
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
  };
});
jest.mock("bcryptjs", () => ({ __esModule: true, default: { compare: jest.fn() } }));
jest.mock("../../apps/auth-service/src/utils/access-token", () => ({
  __esModule: true,
  signAccessToken: () => "access-token",
}));
jest.mock("../../apps/auth-service/src/utils/refresh-tokens", () => ({
  __esModule: true,
  issueRefreshToken: async () => "refresh-token",
  retireRefreshToken: jest.fn(),
  revokeRefreshToken: jest.fn(),
  revokeRefreshTokensFromCookies: jest.fn(),
  verifyRefreshToken: jest.fn(),
  REFRESH_COOKIE_BY_ROLE: {
    user: "refresh_token",
    seller: "seller_refresh_token",
    admin: "admin_refresh_token",
  },
}));
jest.mock("../../apps/auth-service/src/utils/cookies/setCookie", () => ({
  __esModule: true,
  MFA_CHALLENGE_COOKIE: "admin_mfa_challenge",
  clearAuthCookies: jest.fn(),
  setAccessCookie: jest.fn(),
  setRefreshCookie: jest.fn(),
  // The password step ends with a challenge rather than a session now
  // (docs/security/admin-2fa.md); this case is about the address lookup.
  setMfaChallengeCookie: jest.fn(),
  clearMfaChallengeCookie: jest.fn(),
}));
jest.mock("../../apps/auth-service/src/utils/dummy-password-hash", () => ({
  __esModule: true,
  DUMMY_PASSWORD_HASH: "dummy-hash",
}));
jest.mock("../../apps/auth-service/src/utils/password-hash", () => ({
  __esModule: true,
  rehashPasswordOnLogin: jest.fn(async () => undefined),
}));
jest.mock("../../apps/auth-service/src/middleware/accountAttemptLimiter", () => ({
  __esModule: true,
  clearAccountFailures: jest.fn(async () => undefined),
  recordAccountFailure: jest.fn(async () => undefined),
}));

import fs from "fs";
import path from "path";
import prisma from "@packages/libs/prisma";
import redis from "@packages/libs/redis";
import bcrypt from "bcryptjs";
import { sendEmail } from "@packages/mail";
import { normaliseEmail } from "../../packages/utils/email";
// The script is plain JS and the spec tsconfig sets allowJs false, so it is required with its
// shape declared here rather than imported. That is the same reason the two copies exist.
const { normaliseEmail: scriptNormaliseEmail } = require("../../scripts/lib/create-admin.js") as {
  normaliseEmail: (email: unknown) => string;
};
import { recordAccountFailure } from "../../apps/auth-service/src/middleware/accountAttemptLimiter";
import { loginAdmin } from "../../apps/auth-service/src/controllers/auth/admin";
import { userRegistration } from "../../apps/auth-service/src/controllers/auth/user-auth";

const db = prisma as any;
const redisDouble = redis as any;

const makeRes = () => {
  const res: any = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.cookie = jest.fn().mockReturnValue(res);
  res.clearCookie = jest.fn().mockReturnValue(res);
  return res;
};

const adminRow = {
  id: "admin-1",
  email: "admin@example.com",
  emailNormalised: "admin@example.com",
  name: "Operator",
  role: "admin",
  password: "stored-hash",
  isBlocked: false,
  isDeleted: false,
  tokenVersion: 1,
};

// The rows the store holds for `users`. The query double answers the way the database does with
// `mode: "insensitive"`: case and surrounding space are not part of the comparison, and `take` is
// honoured - which is what makes a `take: 1` regression visible instead of invisible.
let userRows: any[] = [];

beforeEach(() => {
  jest.clearAllMocks();
  store.clear();
  expiresAt.clear();
  userRows = [{ ...adminRow }];
  // The two queries the helper makes, answered the way the database answers them: the indexed
  // equality on the stored normalised field, and the exact-match probe for a row that predates it.
  db.users.findMany.mockImplementation(async ({ where, take }: any) => {
    if (where?.emailNormalised !== undefined) {
      return userRows
        .filter((row) => row.emailNormalised === where.emailNormalised)
        .slice(0, take ?? 2);
    }
    const forms: string[] = where?.email?.in ?? [];
    return userRows.filter((row) => forms.includes(row.email)).slice(0, take ?? 2);
  });
  db.users.updateMany.mockResolvedValue({ count: 1 });
  (bcrypt as any).compare.mockResolvedValue(true);
});

const login = async (typed: string) => {
  const res = makeRes();
  const next = jest.fn();
  await loginAdmin({ body: { email: typed, password: "correct-horse" } } as any, res, next);
  return { res, next };
};

it("signs in with the address in the case it was typed in, and in lowercase, resolving to one row", async () => {
  const capital = await login("Admin@Example.COM");
  const lower = await login("admin@example.com");

  expect(capital.next).not.toHaveBeenCalled();
  expect(capital.res.status).toHaveBeenCalledWith(200);
  expect(lower.res.status).toHaveBeenCalledWith(200);
  // One indexed equality on the stored normalised field, and no regex: this is the ordinary
  // lookup, and it costs the same whatever spelling was typed.
  const indexed = db.users.findMany.mock.calls
    .map((call: any[]) => call[0])
    .filter((args: any) => args?.where?.emailNormalised !== undefined);
  // Two rows asked for, because a sparse unique index cannot promise the value is unique across
  // rows that have not been backfilled yet - so one row cannot be told from two.
  expect(indexed[0]).toEqual({
    where: { emailNormalised: "admin@example.com" },
    take: 2,
  });
  expect(indexed[1]).toEqual(indexed[0]);
  // The probe for a row that predates the field was not needed and did not run.
  expect(
    db.users.findMany.mock.calls.filter((call: any[]) => call[0]?.where?.email?.in).length,
  ).toBe(0);
});

it("trims a pasted space, which is the same defect as a capital", async () => {
  const padded = await login("  admin@example.com  ");

  expect(padded.res.status).toHaveBeenCalledWith(200);
  expect(db.users.findMany).toHaveBeenCalledWith({
    where: { emailNormalised: "admin@example.com" },
    take: 2,
  });
});

it("reaches a row written before the normalised field, and fills it in", async () => {
  // A row that predates the field holds no value in it, so the indexed equality cannot see it.
  // The probe asks for the exact stored address in the two spellings such a row can hold, which
  // reaches it in the spelling it was written in - and the login then fills in both fields, so
  // the next login is the ordinary indexed one. Reaching a row stored with a capital from a
  // lowercase login is the backfill's job, not this lookup's: there is no index to do it with
  // until every row carries the value.
  userRows = [{ ...adminRow, email: "Admin@Example.com", emailNormalised: null }];

  const { res, next } = await login("Admin@Example.com");

  expect(next).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(200);
  // The indexed equality found nothing - the row carries no value in the field - so the exact
  // probe asked for the normalised spelling, which is the one this person typed.
  expect(db.users.findMany).toHaveBeenCalledWith({
    where: { emailNormalised: "admin@example.com" },
    take: 2,
  });
  expect(db.users.findMany).toHaveBeenCalledWith({
    where: { email: { in: ["admin@example.com", "Admin@Example.com"] } },
    take: 2,
  });
  // And the row is converged to the one form every lookup asks for - both fields - filtered on
  // the form that matched so a concurrent change loses the race instead of being overwritten.
  expect(db.users.updateMany).toHaveBeenCalledWith({
    where: { id: "admin-1", email: "Admin@Example.com" },
    data: { email: "admin@example.com", emailNormalised: "admin@example.com" },
  });
});

it("refuses an address that matches two rows, and signs nobody in", async () => {
  // Two rows differing only in case is the state the backfill exists to clear. Signing in on
  // either would put this person inside an account that may not be theirs.
  // Both rows predate the field, which is the only way one address can still match two rows: the
  // indexed equality cannot, and the exact probe asks for both spellings.
  userRows = [
    { id: "admin-a", email: "admin@example.com", emailNormalised: null },
    { id: "admin-b", email: "Admin@Example.com", emailNormalised: null },
  ];
  const logged = jest.spyOn(console, "error").mockImplementation(() => undefined);

  // Typed in the odd spelling, so the probe asks for both and both answer. This is the only
  // shape in which one address can still match two rows, and the refusal is what makes it safe.
  const { res, next } = await login("Admin@Example.com");

  // Indistinguishable from a wrong password, which is the standard for the whole login path:
  // same error, the same dummy compare paid, the same counter moved, no session set. Anything
  // that answers differently because of what the database holds is an oracle, and this branch is
  // reachable by anyone who knows an address.
  expect(next).toHaveBeenCalledTimes(1);
  expect(String(next.mock.calls[0][0]?.message)).toBe("Invalid email or password");
  expect(res.status).not.toHaveBeenCalledWith(200);
  expect(res.cookie).not.toHaveBeenCalled();
  expect(bcrypt.compare).toHaveBeenCalledWith("correct-horse", "dummy-hash");
  expect(recordAccountFailure).toHaveBeenCalledTimes(1);
  // Nothing was written: it did not pick the first row and carry on.
  expect(db.users.updateMany).not.toHaveBeenCalled();
  // The ids are in the log, which is where an operator finds the collision - and nowhere else.
  expect(logged.mock.calls.flat().join(" ")).toContain("admin-a, admin-b");
  logged.mockRestore();
});

it("signs the person in even when the convergence write fails", async () => {
  // A second row already holding the normalised form is P2002. The password was right; a
  // convergence that could not happen is a thing to report, never a refusal.
  userRows = [{ ...adminRow, email: "Admin@Example.com", emailNormalised: null }];
  db.users.updateMany.mockRejectedValueOnce(
    Object.assign(new Error("Unique constraint failed"), { code: "P2002" }),
  );
  const logged = jest.spyOn(console, "error").mockImplementation(() => undefined);

  const { res, next } = await login("Admin@Example.com");

  expect(next).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(200);
  expect(logged.mock.calls.flat().join(" ")).toContain("P2002");
  logged.mockRestore();
});

it("reaches a row stored with a stray space, which base's exact match could reach", async () => {
  // A regression guard, not a nicety: the probe trims what was typed before it builds its forms,
  // so a row stored with the space would be the one spelling never asked for - and base's exact
  // match on the typed string found it. The raw form is the third candidate for that reason.
  userRows = [{ ...adminRow, email: "admin@example.com ", emailNormalised: null }];

  const { res, next } = await login("admin@example.com ");

  expect(next).not.toHaveBeenCalled();
  expect(res.status).toHaveBeenCalledWith(200);
  expect(db.users.findMany).toHaveBeenCalledWith({
    where: { email: { in: ["admin@example.com", "admin@example.com "] } },
    take: 2,
  });
});

it("refuses two rows that carry the same normalised value, on the indexed path", async () => {
  // The ordinary path, not the legacy probe: the field is not unique across rows that predate the
  // sparse index (and the index is sparse, so it never promises uniqueness for a row without a
  // value). Different stored addresses, one compared value - the state a second registration can
  // reach before the index exists, and the state the refusal is for. A single-result query could
  // not see it, which is why the indexed read asks for two rows.
  userRows = [
    { ...adminRow, id: "admin-a", email: "admin@example.com" },
    { ...adminRow, id: "admin-b", email: "admin@example.com.evil.test" },
  ];
  userRows[1].emailNormalised = "admin@example.com";
  const logged = jest.spyOn(console, "error").mockImplementation(() => undefined);

  const { res, next } = await login("admin@example.com");

  expect(next).toHaveBeenCalledTimes(1);
  expect(String(next.mock.calls[0][0]?.message)).toBe("Invalid email or password");
  expect(res.status).not.toHaveBeenCalledWith(200);
  expect(res.cookie).not.toHaveBeenCalled();
  expect(recordAccountFailure).toHaveBeenCalledTimes(1);
  expect(logged.mock.calls.flat().join(" ")).toContain("admin-a, admin-b");
  logged.mockRestore();
});

it("keeps the one helper and the script's own copy in agreement", () => {
  // scripts/lib/create-admin.js is plain JS run by node, and the spec tsconfig sets allowJs
  // false, so it cannot import the TypeScript helper. Two copies are the price; this case is
  // what stops them drifting. Every shape a person or a caller can produce is in the list.
  const inputs: unknown[] = [
    "  Zeyad@Example.COM ",
    "zeyad@example.com",
    "ZEYAD@EXAMPLE.COM",
    "",
    "   ",
    undefined,
    null,
    "ünïcode@Example.com",
    "first.last+tag@Example.co.uk",
  ];

  for (const input of inputs) {
    expect(scriptNormaliseEmail(input)).toBe(normaliseEmail(input));
  }
  // And the shapes that decide behaviour rather than equality.
  expect(normaliseEmail(undefined)).toBe("");
  expect(normaliseEmail(null)).toBe("");
  expect(normaliseEmail("  Mixed@Case  ")).toBe("mixed@case");
});

it("is the helper every identifier site calls, not one route's private copy", () => {
  // The next site that reads or writes an address has to reach for this rather than putting
  // req.body.email into a query, and a static case is the only way to see a site that has not
  // been written yet.
  //
  // Two earlier versions of this case were wrong in ways only a mutation showed. The first pinned
  // one spelling - the shorthand `where: { email }` on findUnique - so `email: email`, a
  // findFirst, or any of the writes went past it. The second decided by NAME: "this variable was
  // assigned from the helper somewhere in this file", which `let address = normaliseEmail(email);
  // address = email;` walks straight through. This version follows the assignments in order and
  // treats a helper name that is later given any other value as an offence of its own.
  const files = [
    "apps/auth-service/src/controllers/auth/admin.ts",
    "apps/auth-service/src/controllers/auth/user-auth.ts",
    "apps/auth-service/src/controllers/auth/seller.ts",
    "apps/auth-service/src/controllers/auth/password.ts",
    "apps/auth-service/src/middleware/accountAttemptLimiter.ts",
    "apps/auth-service/src/utils/auth.helper.ts",
    "apps/admin-service/src/controllers/admin/admins.ts",
    // The two admin-service routes that create a row for the other side of a demotion or a
    // promotion: they write an address, so they are in the class, and they were the two that
    // were missed.
    "apps/admin-service/src/controllers/admin/sellers.ts",
    "apps/admin-service/src/controllers/admin/users.ts",
  ];

  const read = (rel: string) => fs.readFileSync(path.join(__dirname, "../..", rel), "utf8");

  // The slice of source from an opening `(` or `{` to its match, so a call or a where clause is
  // read as one unit rather than as the rest of the file.
  const balanced = (source: string, open: number) => {
    const opener = source[open];
    const closer = opener === "(" ? ")" : "}";
    let depth = 0;
    for (let i = open; i < source.length; i++) {
      if (source[i] === opener) depth++;
      else if (source[i] === closer) {
        depth--;
        if (depth === 0) return source.slice(open, i + 1);
      }
    }
    return source.slice(open);
  };

  const methods = [
    "findUnique",
    "findUniqueOrThrow",
    "findFirst",
    "findFirstOrThrow",
    "findMany",
    "update",
    "updateMany",
    "upsert",
    "count",
    "delete",
    "deleteMany",
    "aggregate",
    "groupBy",
  ];

  const offences: string[] = [];
  let examined = 0;

  for (const file of files) {
    const source = read(file);

    // The names this file gave the helper's output, and every later assignment that takes one
    // away from it. A name is not a value.
    const helperNames = new Set<string>();
    const assignment =
      /(?:^|[;{}\n])\s*(?:(?:const|let|var)\s+)?([A-Za-z_$][\w$]*)\s*(?::[^=;\n]+)?=(?!=)\s*([^;\n]+)/g;
    for (const match of source.matchAll(assignment)) {
      const [, name, value] = match;
      if (/^\s*(?:await\s+)?normaliseEmail\s*\(/.test(value)) {
        helperNames.add(name);
        continue;
      }
      if (helperNames.has(name)) {
        helperNames.delete(name);
        offences.push(`${file}: ${name} = ${value.trim().slice(0, 60)}`);
      }
    }

    // The two query parameters findByAddress supplies: the normalised address, and the forms a
    // probe for a row that predates the field asks for. Both are the helper's output by
    // construction, so a call inside one is not an offence.
    const probeParams = new Set<string>();
    for (const match of source.matchAll(
      /by(?:Normalised|StoredEmail)\s*:\s*(?:async\s*)?\(\s*([A-Za-z_$][\w$]*)\s*\)/g,
    )) {
      probeParams.add(match[1]);
    }

    const callPattern = new RegExp(
      `prisma\\.(?:users|sellers)\\.(${methods.join("|")})\\s*\\(`,
      "g",
    );
    for (const call of source.matchAll(callPattern)) {
      const callAt = call.index!;
      const body = balanced(source, callAt + call[0].length - 1);

      // A value passes if it is the helper, a name that still holds the helper's output, the
      // row's own stored form in a converging filter, or one of the two query parameters
      // findByAddress supplies.
      const acceptable = (expression: string) => {
        const value = expression.trim();
        return (
          /^normaliseEmail\s*\(/.test(value) ||
          helperNames.has(value) ||
          /\.stored$/.test(value) ||
          probeParams.has(value)
        );
      };

      for (const where of body.matchAll(/\bwhere\s*:\s*\{/g)) {
        const whereAt = where.index! + where[0].length - 1;
        const whereBody = balanced(body, whereAt);
        // Key position only: the address as a key of the where clause, not as an argument to
        // something inside it (`normaliseEmail(email)` mentions it too). Both keys count: the
        // normalised field the ordinary lookup asks for, and the stored address a probe uses.
        for (const binding of whereBody.matchAll(/(?:^|[{,])\s*(email|emailNormalised)\b\s*(:?)/g)) {
          examined++;
          const key = binding[1];
          if (binding[2] === "") {
            // The shorthand: the typed value, straight into the query.
            offences.push(`${file} ${call[1]} where.${key} (shorthand)`);
            continue;
          }
          const rest = whereBody.slice(binding.index! + binding[0].length);
          const trimmed = rest.trimStart();
          let value: string;
          if (trimmed.startsWith("{")) {
            value = balanced(
              whereBody,
              binding.index! + binding[0].length + (rest.length - trimmed.length),
            );
          } else {
            value = (rest.match(/^[^,}]*/) ?? [""])[0].trim();
          }
          const ok = value.startsWith("{")
            ? acceptable(value.match(/\b(?:in|equals)\s*:\s*([^,}]+)/)?.[1] ?? "")
            : acceptable(value);
          if (!ok) offences.push(`${file} ${call[1]} where.${key} = ${value.slice(0, 60)}`);
        }
      }
    }
  }

  // The scan is only worth anything if it saw the class: a dozen address-keyed calls today.
  expect(examined).toBeGreaterThanOrEqual(12);
  expect(offences).toEqual([]);

  // And the writes: a row written with the typed form, or without the normalised value, is a row
  // the ordinary lookup will not find - the half of this defect that would have shipped if only
  // the reads moved. Every create that writes an address writes both, and so does the
  // convergence write and the script that creates the first admin.
  const writesBoth = (source: string) =>
    /email: address,[\s\S]{0,400}?emailNormalised: address/.test(source);
  expect(writesBoth(read("apps/auth-service/src/controllers/auth/user-auth.ts"))).toBe(true);
  expect(writesBoth(read("apps/auth-service/src/controllers/auth/seller.ts"))).toBe(true);
  expect(writesBoth(read("apps/admin-service/src/controllers/admin/admins.ts"))).toBe(true);
  expect(writesBoth(read("apps/admin-service/src/controllers/admin/sellers.ts"))).toBe(true);
  expect(writesBoth(read("apps/admin-service/src/controllers/admin/users.ts"))).toBe(true);
  expect(read("scripts/lib/create-admin.js")).toMatch(/emailNormalised: address/);
  for (const file of [
    "apps/auth-service/src/controllers/auth/admin.ts",
    "apps/auth-service/src/controllers/auth/user-auth.ts",
    "apps/auth-service/src/controllers/auth/seller.ts",
    "apps/admin-service/src/controllers/admin/admins.ts",
  ]) {
    expect(read(file)).toMatch(
      /data: \{ email: match\.normalised, emailNormalised: match\.normalised \}/,
    );
  }

  // No site keeps its own normalisation beside the helper.
  for (const file of files) {
    expect(read(file)).not.toMatch(/\.trim\(\)\.toLowerCase\(\)/);
  }
});

it("counts one address once for the OTP cooldown, whatever case it is typed in", async () => {
  // The cooldown is a Redis key built from the address. Written under one spelling and read
  // under another it is not a cooldown at all: a registration with a capital and a second one
  // with lowercase were two addresses to it, and both mails went out.
  const register = async (typed: string) => {
    const res = makeRes();
    const next = jest.fn();
    await userRegistration(
      {
        body: {
          email: typed,
          name: "Zeyad",
          password: "Correct1Horse",
          phone: "+201012345678",
        },
        headers: {},
        ip: "1.2.3.4",
      } as any,
      res,
      next,
    );
    return { res, next };
  };

  const first = await register("Zeyad@Example.COM");
  expect(first.next).not.toHaveBeenCalled();
  expect(first.res.status).toHaveBeenCalledWith(200);
  expect(sendEmail).toHaveBeenCalledTimes(1);
  // One key, under the normalised address, which is the one the second request will read.
  expect(redisDouble.__keys()).toContain(
    "otp_cooldown:register:user:zeyad@example.com:1.2.3.4",
  );

  const second = await register("zeyad@example.com");
  // Refused by the cooldown, not by the existence check and not by the request budget: the
  // cooldown is the first restriction the route asks, and its refusal is the one that names the
  // minute.
  expect(second.next).toHaveBeenCalledTimes(1);
  expect(String(second.next.mock.calls[0][0]?.message)).toMatch(/wait for 1 minute/i);
  // Nothing was mailed for the second attempt.
  expect(sendEmail).toHaveBeenCalledTimes(1);
});
