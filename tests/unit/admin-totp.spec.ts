// The authenticator arithmetic, pinned to numbers this code did not produce.
//
// RFC 6238 publishes eight-digit vectors for the seed "12345678901234567890"; the six-digit
// form the app asks for is the same truncated number with the last two digits dropped, so
// both are asserted against the same published table. The third block is one value from an
// independent implementation (Python's hmac/base64, not this file) for a fixed key and time,
// so a change that keeps this code self-consistent still has to agree with something else.
import {
  TOTP_STEP_SECONDS,
  base32Decode,
  base32Encode,
  checkTotp,
  generateTotpSecret,
  hotpValue,
  normaliseTotpCode,
  otpauthUri,
  totpAt,
  totpStepAt,
} from "../../packages/libs/auth/totp";

// RFC 6238's seed: the ASCII bytes of "12345678901234567890".
const RFC_SEED = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

describe("base32", () => {
  it("round-trips arbitrary bytes", () => {
    const bytes = Buffer.from([0, 1, 2, 250, 251, 252, 253, 254, 255, 42]);
    expect(base32Decode(base32Encode(bytes))).toEqual(bytes);
  });

  it("ignores the spaces, dashes and padding a person copies in", () => {
    const secret = generateTotpSecret();
    const grouped = (secret.match(/.{1,4}/g) ?? []).join(" ");
    expect(base32Decode(grouped)).toEqual(base32Decode(secret));
    expect(base32Decode(`${secret}====`)).toEqual(base32Decode(secret));
    expect(base32Decode(secret.toLowerCase())).toEqual(base32Decode(secret));
  });

  it("refuses a character outside the alphabet instead of skipping it", () => {
    // "1" is the character a person types for "I" or "L"; a decoder that dropped it would
    // verify against a key nobody enrolled.
    expect(() => base32Decode("JBSW1Y3D")).toThrow(/outside the alphabet/);
    expect(() => base32Decode("")).toThrow(/empty/);
  });

  it("generates a 160-bit seed in the form an authenticator app accepts", () => {
    const secret = generateTotpSecret();
    expect(secret).toMatch(/^[A-Z2-7]+$/);
    expect(base32Decode(secret)).toHaveLength(20);
  });
});

describe("the RFC 6238 vectors", () => {
  const key = base32Decode(RFC_SEED);
  const table: Array<[number, string]> = [
    [59, "94287082"],
    [1111111109, "07081804"],
    [1111111111, "14050471"],
    [1234567890, "89005924"],
    [2000000000, "69279037"],
    [20000000000, "65353130"],
  ];

  it.each(table)("T=%i is %s at eight digits", (seconds, expected) => {
    expect(hotpValue(key, Math.floor(seconds / TOTP_STEP_SECONDS), 8)).toBe(expected);
  });

  it.each(table)("T=%i is the same number at the six digits the app asks for", (seconds, expected) => {
    expect(totpAt(RFC_SEED, seconds * 1000)).toBe(expected.slice(-6));
  });
});

describe("a value from an independent implementation", () => {
  // Key = bytes 0x01..0x14, produced by Python's hmac + base64 (not by this file):
  //   hotp("AEBAGBAFAYDQQCIKBMGA2DQPCAIREEYU", 1700000000 // 30) = "957349"
  //   hotp("AEBAGBAFAYDQQCIKBMGA2DQPCAIREEYU", 1766236800 // 30) = "802779"
  const SECRET = "AEBAGBAFAYDQQCIKBMGA2DQPCAIREEYU";

  it("agrees at 1700000000", () => {
    expect(totpAt(SECRET, 1700000000 * 1000)).toBe("957349");
  });

  it("agrees at 1766236800", () => {
    expect(totpAt(SECRET, 1766236800 * 1000)).toBe("802779");
  });
});

describe("the drift window", () => {
  const secret = "AEBAGBAFAYDQQCIKBMGA2DQPCAIREEYU";
  const at = 1766236800 * 1000;
  const step = totpStepAt(at);

  const codeForStep = (offset: number) =>
    hotpValue(base32Decode(secret), step + offset);

  it("accepts the step before, the current step and the step after", () => {
    for (const offset of [-1, 0, 1]) {
      const check = checkTotp(secret, codeForStep(offset), { atMs: at });
      expect(check).toEqual({ ok: true, step: step + offset });
    }
  });

  it("refuses two steps out in either direction", () => {
    for (const offset of [-2, 2]) {
      expect(checkTotp(secret, codeForStep(offset), { atMs: at })).toEqual({ ok: false });
    }
  });

  it("refuses a code that is not six digits, without reading the seed", () => {
    expect(checkTotp(secret, "12345", { atMs: at })).toEqual({ ok: false });
    expect(checkTotp(secret, "1234567", { atMs: at })).toEqual({ ok: false });
    expect(checkTotp(secret, "abcdef", { atMs: at })).toEqual({ ok: false });
    expect(checkTotp(secret, "", { atMs: at })).toEqual({ ok: false });
  });

  it("reports the step it matched, which is what the caller records to refuse a replay", () => {
    const check = checkTotp(secret, codeForStep(0), { atMs: at });
    expect(check.ok && check.step).toBe(step);
  });
});

describe("normalising what a person typed", () => {
  it("keeps six digits and drops spaces and dashes", () => {
    expect(normaliseTotpCode(" 123 456 ")).toBe("123456");
    expect(normaliseTotpCode("123-456")).toBe("123456");
  });

  it("refuses anything else", () => {
    expect(normaliseTotpCode("12345")).toBeNull();
    expect(normaliseTotpCode("1234567")).toBeNull();
    expect(normaliseTotpCode("12a456")).toBeNull();
    expect(normaliseTotpCode(undefined)).toBeNull();
  });
});

describe("the otpauth URI", () => {
  it("carries the seed and the parameters this file verifies with", () => {
    const uri = otpauthUri({
      secret: "AEBAGBAFAYDQQCIKBMGA2DQPCAIREEYU",
      account: "admin@example.com",
      issuer: "Bingo",
    });
    const parsed = new URL(uri);
    expect(uri.startsWith("otpauth://totp/Bingo:admin%40example.com?")).toBe(true);
    expect(parsed.searchParams.get("secret")).toBe("AEBAGBAFAYDQQCIKBMGA2DQPCAIREEYU");
    expect(parsed.searchParams.get("issuer")).toBe("Bingo");
    expect(parsed.searchParams.get("digits")).toBe("6");
    expect(parsed.searchParams.get("period")).toBe("30");
    expect(parsed.searchParams.get("algorithm")).toBe("SHA1");
  });
});
