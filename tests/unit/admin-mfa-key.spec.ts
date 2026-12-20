// The sealing key, at the three moments it can go wrong.
//
// A TOTP seed is stored sealed under ADMIN_TOTP_KEY (or ACCESS_TOKEN_SECRET through HKDF). Change
// the key and every sealed seed stops opening. The fingerprint row is how the deployment notices
// that at boot instead of one admin at a time, and the cases here assert the four answers the
// boot check has to give, the readiness answer that makes a deploy roll back, and the sign-in
// refusal an admin actually meets.
//
// What the cases do NOT do is start a service: the check is driven against a row store, and the
// sign-in against the real controller with the real limiter and challenge modules.
import express from "express";
import { once } from "events";
import bcrypt from "bcryptjs";

const rows: { id: string; fingerprint: string }[] = [];
const adminUser = {
  id: "admin-1",
  email: "operator@example.com",
  emailNormalised: "operator@example.com",
  role: "admin",
  password: bcrypt.hashSync("correct horse battery staple", 4),
  isBlocked: false,
  isDeleted: false,
  tokenVersion: 3,
  totpEnrolledAt: new Date(),
  totpSecretSealed: "sealed",
};

jest.mock("@packages/libs/prisma", () => ({
  __esModule: true,
  default: {
    admin_mfa_key: {
      findFirst: jest.fn(async () => rows[0] ?? null),
      create: jest.fn(async ({ data }: any) => {
        if (rows.length) {
          const error: any = new Error("Unique constraint failed");
          error.code = "P2002";
          throw error;
        }
        rows.push({ id: "key-1", fingerprint: data.fingerprint });
        return rows[0];
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const row = rows.find((candidate) => candidate.fingerprint === where.fingerprint);
        if (!row) return { count: 0 };
        row.fingerprint = data.fingerprint;
        return { count: 1 };
      }),
    },
    users: {
      findMany: jest.fn(async () => [adminUser]),
      updateMany: jest.fn(async () => ({ count: 0 })),
    },
  },
}));

jest.mock("@packages/libs/redis", () => {
  const store = new Map<string, string>();
  return {
    __esModule: true,
    default: {
      get: jest.fn(async (key: string) => store.get(key) ?? null),
      set: jest.fn(async (key: string, value: string) => {
        store.set(key, String(value));
        return "OK";
      }),
      del: jest.fn(async (...keys: any[]) => keys.flat().length),
      incr: jest.fn(async (key: string) => {
        const next = Number(store.get(key) ?? 0) + 1;
        store.set(key, String(next));
        return next;
      }),
      expire: jest.fn(async () => 1),
      ttl: jest.fn(async () => 60),
      eval: jest.fn(async () => 1),
    },
  };
});

jest.mock("@packages/libs/audit/audit-log", () => ({
  __esModule: true,
  writeAuditLog: jest.fn(async () => undefined),
  reportAuditFailure: jest.fn(),
}));

// The key comes from the environment, so it is set before anything reads it.
const KEY_A = "a".repeat(64);
const KEY_B = "b".repeat(64);

const load = () => {
  const keyModule = require("../../apps/auth-service/src/utils/admin-mfa-key");
  const health = require("../../packages/middleware/health");
  const admin = require("../../apps/auth-service/src/controllers/auth/admin");
  const { adminTotpKeyFingerprint } = require("../../packages/libs/auth/secret-box");
  return { ...keyModule, ...health, ...admin, adminTotpKeyFingerprint };
};

const start = async (app: express.Express) => {
  const server = app.listen(0);
  await once(server, "listening");
  const address = server.address() as any;
  return { server, base: `http://127.0.0.1:${address.port}` };
};

describe("admin second factor: the sealing key at boot", () => {
  beforeEach(() => {
    rows.length = 0;
    jest.resetModules();
    process.env.ADMIN_TOTP_KEY = KEY_A;
    delete process.env.ADMIN_TOTP_KEY_ROTATED;
  });

  it("seals the fingerprint on the first boot and does not refuse", async () => {
    const { checkSealingKeyAtBoot, adminMfaKeyRefusal, adminTotpKeyFingerprint } = load();

    const refusal = await checkSealingKeyAtBoot();

    // Absent is the state a new deployment is in, not a mismatch: refusing here would make a
    // fresh deploy unable to serve at all.
    expect(refusal).toBeNull();
    expect(adminMfaKeyRefusal()).toBeNull();
    expect(rows).toHaveLength(1);
    expect(rows[0].fingerprint).toBe(adminTotpKeyFingerprint());
  });

  it("does not refuse when the key is the one the deployment enrolled with", async () => {
    const { checkSealingKeyAtBoot, adminMfaKeyRefusal, adminTotpKeyFingerprint } = load();
    rows.push({ id: "key-1", fingerprint: adminTotpKeyFingerprint() });

    expect(await checkSealingKeyAtBoot()).toBeNull();
    expect(adminMfaKeyRefusal()).toBeNull();
    expect(rows).toHaveLength(1);
  });

  it("holds a refusal that names the key when the key moved, and does not exit", async () => {
    const { checkSealingKeyAtBoot, adminMfaKeyRefusal, adminTotpKeyFingerprint, sealingKeyMismatchMessage } =
      load();
    const exit = jest.spyOn(process, "exit").mockImplementation((() => undefined) as any);
    rows.push({ id: "key-1", fingerprint: adminTotpKeyFingerprint() });
    process.env.ADMIN_TOTP_KEY = KEY_B;

    const refusal = await checkSealingKeyAtBoot();

    // The sentence is the operator's: it says which variable moved, what that did to the seeds,
    // and both ways back. It is the same sentence /ready logs and the sign-in returns.
    expect(refusal).toBe(sealingKeyMismatchMessage("ADMIN_TOTP_KEY"));
    expect(refusal).toContain("ADMIN_TOTP_KEY");
    expect(refusal).toContain("no admin can sign in");
    expect(refusal).toContain("ADMIN_TOTP_KEY_ROTATED=accept");
    expect(refusal).toContain("scripts/reset-admin-2fa.mjs");
    expect(adminMfaKeyRefusal()).toBe(refusal);
    // auth-service serves buyers and sellers: an admin-only condition must not take it down.
    expect(exit).not.toHaveBeenCalled();
    // And the old fingerprint is left alone, so restoring the key needs no repair.
    expect(rows).toHaveLength(1);
    expect(rows[0].fingerprint).not.toBe(adminTotpKeyFingerprint());
    exit.mockRestore();
  });

  it("names ACCESS_TOKEN_SECRET when that is where the key came from", async () => {
    const { checkSealingKeyAtBoot, adminTotpKeyFingerprint } = load();
    rows.push({ id: "key-1", fingerprint: adminTotpKeyFingerprint() });
    delete process.env.ADMIN_TOTP_KEY;
    process.env.ACCESS_TOKEN_SECRET = "an-access-token-secret-long-enough-to-derive-a-key";

    const refusal = await checkSealingKeyAtBoot();

    expect(refusal).toContain("ACCESS_TOKEN_SECRET");
  });

  it("accepts a deliberate rotation once, and says every enrolment has to be redone", async () => {
    const { checkSealingKeyAtBoot, adminMfaKeyRefusal, adminTotpKeyFingerprint } = load();
    rows.push({ id: "key-1", fingerprint: adminTotpKeyFingerprint() });
    process.env.ADMIN_TOTP_KEY = KEY_B;
    process.env.ADMIN_TOTP_KEY_ROTATED = "accept";
    const logged = jest.spyOn(console, "error").mockImplementation(() => undefined);

    expect(await checkSealingKeyAtBoot()).toBeNull();
    expect(adminMfaKeyRefusal()).toBeNull();
    // The row now holds the new key, so the next boot compares against it and the flag is no
    // longer needed.
    expect(rows[0].fingerprint).toBe(adminTotpKeyFingerprint());
    expect(logged.mock.calls.map((call) => String(call[0])).join("\n")).toContain("re-enrol");

    delete process.env.ADMIN_TOTP_KEY_ROTATED;
    expect(await checkSealingKeyAtBoot()).toBeNull();
    logged.mockRestore();
  });

  it("holds the refusal when the rotation write matches no row", async () => {
    // The row moves between the read that produced the refusal and the write meant to clear it:
    // another boot accepted the same rotation first, or something else wrote the row. This process
    // did not clear the refusal, so it must not answer as though it had - the next boot re-checks
    // against the row as it stands. A guard that cannot do its job must not report success.
    const { checkSealingKeyAtBoot, adminMfaKeyRefusal, adminTotpKeyFingerprint, sealingKeyMismatchMessage } = load();
    const prisma = require("@packages/libs/prisma").default;
    rows.push({ id: "key-1", fingerprint: adminTotpKeyFingerprint() });
    process.env.ADMIN_TOTP_KEY = KEY_B;
    process.env.ADMIN_TOTP_KEY_ROTATED = "accept";
    const logged = jest.spyOn(console, "error").mockImplementation(() => undefined);
    prisma.admin_mfa_key.updateMany.mockResolvedValueOnce({ count: 0 });

    const refusal = await checkSealingKeyAtBoot();

    expect(refusal).toBe(sealingKeyMismatchMessage("ADMIN_TOTP_KEY"));
    // The refusal is still the service's, so /ready stays down and a sign-in still meets it.
    expect(adminMfaKeyRefusal()).toBe(refusal);
    expect(logged.mock.calls.map((call) => String(call[0])).join("\n")).toContain("did not clear the refusal");

    delete process.env.ADMIN_TOTP_KEY_ROTATED;
    logged.mockRestore();
  });
});

describe("admin second factor: what a sealing-key refusal does to the service", () => {
  beforeEach(() => {
    rows.length = 0;
    jest.resetModules();
    process.env.ADMIN_TOTP_KEY = KEY_A;
    delete process.env.ADMIN_TOTP_KEY_ROTATED;
  });

  it("fails /ready with the deployment check down, and leaves /health up", async () => {
    const { mountHealthRoutes } = load();
    const app = express();
    mountHealthRoutes(app, "auth-service", {
      database: { $runCommandRaw: async () => ({ ok: 1 }) },
      readiness: () => "ADMIN_TOTP_KEY does not match the key this deployment enrolled its admin second factor with.",
    });
    const logged = jest.spyOn(console, "error").mockImplementation(() => undefined);
    const { server, base } = await start(app);

    const ready = await fetch(`${base}/ready`);
    const readyBody: any = await ready.json();
    const health = await fetch(`${base}/health`);

    // 503 is the deploy's signal to roll back: the release's own smoke test reads this, and the
    // process keeps serving buyers and sellers meanwhile.
    expect(ready.status).toBe(503);
    expect(readyBody.checks.deployment).toBe("down");
    expect(health.status).toBe(200);
    // /ready is unauthenticated, so the sentence goes to the log and not into the body.
    expect(JSON.stringify(readyBody)).not.toContain("ADMIN_TOTP_KEY");
    expect(logged.mock.calls.map((call) => String(call[1] ?? call[0])).join("\n")).toContain("ADMIN_TOTP_KEY");

    server.close();
    logged.mockRestore();
  });

  it("answers /ready 200 when there is nothing to refuse", async () => {
    const { mountHealthRoutes } = load();
    const app = express();
    mountHealthRoutes(app, "auth-service", {
      database: { $runCommandRaw: async () => ({ ok: 1 }) },
      readiness: () => null,
    });
    const { server, base } = await start(app);

    const ready = await fetch(`${base}/ready`);

    expect(ready.status).toBe(200);
    server.close();
  });

  it("refuses an admin sign-in that proved the password, with the sentence, and mints no challenge", async () => {
    const { checkSealingKeyAtBoot, adminTotpKeyFingerprint, loginAdmin } = load();
    rows.push({ id: "key-1", fingerprint: adminTotpKeyFingerprint() });
    process.env.ADMIN_TOTP_KEY = KEY_B;
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    await checkSealingKeyAtBoot();

    const app = express();
    app.use(express.json());
    app.post("/login", loginAdmin);
    app.use((error: any, _req: any, res: any, _next: any) =>
      res.status(error?.status ?? 500).json({ message: error?.message ?? "error" }),
    );
    const { server, base } = await start(app);

    const response = await fetch(`${base}/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "operator@example.com", password: "correct horse battery staple" }),
    });
    const body: any = await response.json();

    // Not a failed code that looks like a wrong code: the operator is told what moved.
    expect(response.status).toBe(503);
    expect(body.code).toBe("ADMIN_MFA_KEY_MISMATCH");
    expect(body.message).toContain("ADMIN_TOTP_KEY");
    // No challenge cookie: there is nothing a code could be checked against.
    expect(response.headers.get("set-cookie") ?? "").not.toContain("mfa");

    server.close();
  });

  it("still answers a wrong password with the ordinary refusal while the key is wrong", async () => {
    const { checkSealingKeyAtBoot, adminTotpKeyFingerprint, loginAdmin } = load();
    rows.push({ id: "key-1", fingerprint: adminTotpKeyFingerprint() });
    process.env.ADMIN_TOTP_KEY = KEY_B;
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    await checkSealingKeyAtBoot();

    const app = express();
    app.use(express.json());
    app.post("/login", loginAdmin);
    app.use((error: any, _req: any, res: any, _next: any) =>
      res.status(error?.status ?? 500).json({ message: error?.message ?? "error" }),
    );
    const { server, base } = await start(app);

    const response = await fetch(`${base}/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "operator@example.com", password: "wrong password" }),
    });

    // The state of the deployment is behind the password check, so someone without it cannot
    // read it.
    expect(response.status).not.toBe(503);
    server.close();
  });
});
