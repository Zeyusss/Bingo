// How the authenticator seed is stored, and what happens when the row or the key is wrong.
//
// A TOTP seed is a bearer second factor, so the sealed form is the only thing the database
// holds. These cases pin the three properties that makes true: the ciphertext does not
// contain the seed, a modified row fails to open rather than yielding a secret, and a row
// sealed under another key is refused rather than half-read.
import {
  adminTotpKey,
  adminTotpKeySource,
  assertAdminTotpKeyUsable,
  openAdminSecret,
  sealAdminSecret,
} from "../../packages/libs/auth/secret-box";

const ACCESS_SECRET = "access-token-secret-for-tests";

const withEnv = <T,>(values: Record<string, string | undefined>, run: () => T): T => {
  const before: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(values)) {
    before[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return run();
  } finally {
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
};

describe("sealing the seed", () => {
  beforeEach(() => {
    process.env.ACCESS_TOKEN_SECRET = ACCESS_SECRET;
    delete process.env.ADMIN_TOTP_KEY;
  });

  it("round-trips the seed", () => {
    const sealed = sealAdminSecret("JBSWY3DPEHPK3PXP");
    expect(sealed).not.toContain("JBSWY3DPEHPK3PXP");
    expect(sealed.startsWith("v1.")).toBe(true);
    expect(openAdminSecret(sealed)).toBe("JBSWY3DPEHPK3PXP");
  });

  it("uses a fresh IV, so the same seed seals to a different string every time", () => {
    const first = sealAdminSecret("JBSWY3DPEHPK3PXP");
    const second = sealAdminSecret("JBSWY3DPEHPK3PXP");
    expect(first).not.toBe(second);
    expect(openAdminSecret(first)).toBe(openAdminSecret(second));
  });

  it("refuses a row that was modified", () => {
    const sealed = sealAdminSecret("JBSWY3DPEHPK3PXP");
    const parts = sealed.split(".");
    const ciphertext = Buffer.from(parts[3], "base64");
    ciphertext[0] ^= 0xff;
    const tampered = [parts[0], parts[1], parts[2], ciphertext.toString("base64")].join(".");
    expect(() => openAdminSecret(tampered)).toThrow();
  });

  it("refuses a row sealed under another key, and a row in an unknown shape", () => {
    const sealed = sealAdminSecret("JBSWY3DPEHPK3PXP");
    const otherKey = Buffer.alloc(32, 7);
    expect(() => openAdminSecret(sealed, otherKey)).toThrow();
    expect(() => openAdminSecret("v2.aaaa.bbbb.cccc")).toThrow(/shape/);
    expect(() => openAdminSecret("")).toThrow(/shape/);
  });

  it("derives a different key from a different access secret", () => {
    const first = adminTotpKey();
    const second = withEnv({ ACCESS_TOKEN_SECRET: "another-secret-entirely" }, adminTotpKey);
    expect(first.equals(second)).toBe(false);
  });
});

describe("which key is used", () => {
  it("prefers ADMIN_TOTP_KEY when it is set, as 64 hex characters", () => {
    const hex = "a".repeat(64);
    withEnv({ ADMIN_TOTP_KEY: hex, ACCESS_TOKEN_SECRET: ACCESS_SECRET }, () => {
      expect(adminTotpKeySource()).toBe("ADMIN_TOTP_KEY");
      expect(adminTotpKey().equals(Buffer.from(hex, "hex"))).toBe(true);
    });
  });

  it("accepts base64 that decodes to 32 bytes", () => {
    const base64 = Buffer.alloc(32, 3).toString("base64");
    withEnv({ ADMIN_TOTP_KEY: base64, ACCESS_TOKEN_SECRET: ACCESS_SECRET }, () => {
      expect(adminTotpKey().equals(Buffer.alloc(32, 3))).toBe(true);
    });
  });

  it("refuses a key that is not 32 bytes, rather than deriving something anyway", () => {
    withEnv({ ADMIN_TOTP_KEY: "too-short", ACCESS_TOKEN_SECRET: ACCESS_SECRET }, () => {
      expect(() => assertAdminTotpKeyUsable()).toThrow(/32 bytes/);
    });
  });

  it("falls back to the access secret, and says so, when no key is set", () => {
    withEnv({ ADMIN_TOTP_KEY: undefined, ACCESS_TOKEN_SECRET: ACCESS_SECRET }, () => {
      expect(assertAdminTotpKeyUsable()).toBe("ACCESS_TOKEN_SECRET");
    });
  });

  it("refuses when neither is set", () => {
    withEnv({ ADMIN_TOTP_KEY: undefined, ACCESS_TOKEN_SECRET: undefined }, () => {
      expect(() => adminTotpKey()).toThrow(/ADMIN_TOTP_KEY/);
    });
  });
});
