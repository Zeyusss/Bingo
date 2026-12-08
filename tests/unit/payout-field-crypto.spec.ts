/**
 * The identifiers on a payout destination are PII, so they are encrypted before they are
 * written and the database never holds them.
 *
 * What this pins: a value survives a round trip; the same value encrypts differently every
 * time (one random IV per value) but hashes the same (so the caps can sum over it); a
 * tampered ciphertext fails to open rather than decrypting to something else; and nothing
 * the module throws ever contains the plaintext.
 */
import {
  decryptIdentifier,
  encryptIdentifier,
  identifierHashOf,
  lastFourOf,
  sameIdentifier,
} from "../../packages/libs/crypto/payout-field-crypto";

const KEY_A = "a".repeat(64);
const KEY_B = "b".repeat(64);

const withKey = (key: string | undefined) => {
  if (key === undefined) delete process.env.PAYOUT_FIELD_KEY;
  else process.env.PAYOUT_FIELD_KEY = key;
};

beforeEach(() => withKey(KEY_A));
afterAll(() => withKey(KEY_A));

describe("an identifier at rest", () => {
  it("survives a round trip", () => {
    for (const value of ["01012345678", "EG380019000500000000263180002", "29810011234567", "seller@example.test"]) {
      expect(decryptIdentifier(encryptIdentifier(value))).toBe(value);
    }
  });

  it("is stored as a ciphertext, never as the value", () => {
    const sealed = encryptIdentifier("01012345678");
    expect(sealed).not.toContain("01012345678");
    // iv.tag.body
    expect(sealed.split(".")).toHaveLength(3);
  });

  it("encrypts the same value differently each time, and hashes it the same", () => {
    const first = encryptIdentifier("01012345678");
    const second = encryptIdentifier("01012345678");
    expect(first).not.toBe(second);
    expect(decryptIdentifier(first)).toBe(decryptIdentifier(second));
    // Deterministic on purpose: the recipient's daily and monthly caps sum over this.
    expect(identifierHashOf("01012345678")).toBe(identifierHashOf(" 01012345678 "));
    expect(identifierHashOf("01012345678")).not.toBe(identifierHashOf("01012345679"));
  });

  it("fails to open a tampered ciphertext instead of returning something else", () => {
    const sealed = encryptIdentifier("01012345678");
    const parts = sealed.split(".");
    const body = Buffer.from(parts[2], "base64url");
    body[0] = body[0] ^ 0xff;
    const tampered = [parts[0], parts[1], body.toString("base64url")].join(".");
    expect(() => decryptIdentifier(tampered)).toThrow();
    expect(() => decryptIdentifier("not-a-sealed-value")).toThrow(
      "The stored payout identifier is not in the expected shape.",
    );
  });

  it("never puts the plaintext in an error message", () => {
    const sealed = encryptIdentifier("29810011234567");
    const parts = sealed.split(".");
    try {
      decryptIdentifier([parts[0], parts[1], parts[2].slice(0, 4)].join("."));
      throw new Error("should have thrown");
    } catch (error: any) {
      expect(String(error.message)).not.toContain("29810011234567");
    }
  });

  it("refuses to encrypt with no key, or a key of the wrong size", () => {
    withKey(undefined);
    expect(() => encryptIdentifier("01012345678")).toThrow(/PAYOUT_FIELD_KEY is not set/);
    withKey("abcd");
    expect(() => encryptIdentifier("01012345678")).toThrow(/32 bytes/);
  });

  it("groups under one key and not another", () => {
    const underA = identifierHashOf("01012345678");
    withKey(KEY_B);
    expect(identifierHashOf("01012345678")).not.toBe(underA);
    withKey(KEY_A);
    expect(identifierHashOf("01012345678")).toBe(underA);
  });

  it("compares two hashes without leaking where they differ", () => {
    const a = identifierHashOf("01012345678");
    expect(sameIdentifier(a, a)).toBe(true);
    expect(sameIdentifier(a, identifierHashOf("01012345679"))).toBe(false);
    expect(sameIdentifier(a, a.slice(0, 8))).toBe(false);
  });

  it("keeps the last four for display, and nothing for a value too short to show", () => {
    expect(lastFourOf("01012345678")).toBe("5678");
    expect(lastFourOf("EG380019000500000000263180002")).toBe("0002");
    expect(lastFourOf("1234")).toBe("");
  });
});
