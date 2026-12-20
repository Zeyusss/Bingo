// The claim rules, the step-up window, the recovery codes and the filters over their rows.
//
// These are the pure decisions the guards and the controllers share, so they are asserted
// here rather than inferred from a route's behaviour: a guard that reads the wrong method
// and a controller that writes the wrong one would both look healthy through a request.
import {
  ADMIN_PASSWORD_METHOD,
  ADMIN_RECOVERY_METHOD,
  ADMIN_STEP_UP_WINDOW_MINUTES,
  ADMIN_TOTP_METHOD,
  RECOVERY_CODE_COUNT,
  adminMfaSatisfied,
  adminSecondFactorOf,
  formatRecoveryCode,
  generateRecoveryCodes,
  normaliseRecoveryCode,
  recoveryCodeHash,
  stepUpRefusal,
} from "../../packages/libs/auth/admin-mfa";
import {
  unusedRecoveryCodeFor,
  unusedRecoveryCodesFor,
} from "../../apps/auth-service/src/utils/admin-mfa-filters";
import { unset } from "../../packages/libs/mongo/unset";

describe("what satisfies the admin second factor", () => {
  it("refuses a password-only session", () => {
    expect(adminMfaSatisfied([ADMIN_PASSWORD_METHOD])).toBe(false);
    expect(adminMfaSatisfied([])).toBe(false);
  });

  it("refuses a token with no methods at all, which is every token minted before this existed", () => {
    expect(adminMfaSatisfied(undefined)).toBe(false);
    expect(adminMfaSatisfied(null)).toBe(false);
  });

  it("accepts a code and a recovery code", () => {
    expect(adminMfaSatisfied([ADMIN_PASSWORD_METHOD, ADMIN_TOTP_METHOD])).toBe(true);
    expect(adminMfaSatisfied([ADMIN_PASSWORD_METHOD, ADMIN_RECOVERY_METHOD])).toBe(true);
  });

  it("names which factor it was, so the audit row can say", () => {
    expect(adminSecondFactorOf([ADMIN_PASSWORD_METHOD, ADMIN_RECOVERY_METHOD])).toBe(ADMIN_RECOVERY_METHOD);
    expect(adminSecondFactorOf([ADMIN_PASSWORD_METHOD])).toBeNull();
  });

  it("does not accept a method it does not know", () => {
    expect(adminMfaSatisfied(["pwd", "sms"])).toBe(false);
  });
});

describe("the step-up window on the money routes", () => {
  const now = new Date("2026-12-20T12:00:00Z");
  const minutesAgo = (minutes: number) => new Date(now.getTime() - minutes * 60 * 1000);

  it("passes a code entered inside the window", () => {
    expect(stepUpRefusal({ lastAt: minutesAgo(1), now })).toBeNull();
    expect(stepUpRefusal({ lastAt: minutesAgo(ADMIN_STEP_UP_WINDOW_MINUTES), now })).toBeNull();
  });

  it("refuses one entered outside it", () => {
    expect(stepUpRefusal({ lastAt: minutesAgo(ADMIN_STEP_UP_WINDOW_MINUTES + 1), now })).toMatch(
      /authenticator/,
    );
  });

  it("refuses when there is no marker, and when the marker cannot be read", () => {
    expect(stepUpRefusal({ lastAt: null, now })).toMatch(/authenticator/);
    expect(stepUpRefusal({ lastAt: "not a date", now })).toMatch(/authenticator/);
  });

  it("takes a string as well as a Date, because the marker is stored as ISO text", () => {
    expect(stepUpRefusal({ lastAt: minutesAgo(2).toISOString(), now })).toBeNull();
  });
});

describe("recovery codes", () => {
  it("issues ten, ten characters each, from an alphabet without the confusable pairs", () => {
    const codes = generateRecoveryCodes();
    expect(codes).toHaveLength(RECOVERY_CODE_COUNT);
    for (const code of codes) {
      expect(code).toHaveLength(10);
      expect(code).toMatch(/^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{10}$/);
    }
    expect(new Set(codes).size).toBe(codes.length);
  });

  it("reads back what a person typed, and refuses anything that is not one", () => {
    const [code] = generateRecoveryCodes(1);
    expect(normaliseRecoveryCode(formatRecoveryCode(code))).toBe(code);
    expect(normaliseRecoveryCode(code.toLowerCase())).toBe(code);
    expect(normaliseRecoveryCode("ABCDE-FGHJ")).toBeNull(); // ten characters, but I and O are not in the alphabet
    expect(normaliseRecoveryCode("ABCDE")).toBeNull();
    expect(normaliseRecoveryCode(undefined)).toBeNull();
  });

  it("stores a hash bound to the account, so a code copied from another row does not work", () => {
    const [code] = generateRecoveryCodes(1);
    const mine = recoveryCodeHash(code, "admin-1");
    expect(mine).toMatch(/^[0-9a-f]{64}$/);
    expect(mine).not.toContain(code);
    expect(recoveryCodeHash(code, "admin-2")).not.toBe(mine);
  });

  it("formats as two groups of five", () => {
    expect(formatRecoveryCode("ABCDEFGHJK")).toBe("ABCDE-FGHJK");
  });
});

describe("the filters over unused recovery codes", () => {
  // The row's `usedAt` is unwritten until a code is spent, so on Mongo a plain null filter
  // matches nothing. This is the shape that has shipped dead reads before.
  it("matches both the null and the absent form of usedAt", () => {
    expect(unusedRecoveryCodesFor("admin-1")).toEqual({
      userId: "admin-1",
      AND: [unset("usedAt")],
    });
    expect(unusedRecoveryCodeFor("admin-1", "abc")).toEqual({
      userId: "admin-1",
      codeHash: "abc",
      AND: [unset("usedAt")],
    });
  });

  it("carries the two arms unset() promises", () => {
    const [clause] = unusedRecoveryCodesFor("admin-1").AND as any[];
    expect(clause).toEqual({ OR: [{ usedAt: null }, { usedAt: { isSet: false } }] });
  });
});
