import crypto from "node:crypto";

// RFC 6238 time-based one-time passwords: the six-digit kind an authenticator app
// speaks, and the second factor on the admin account (docs/security/admin-2fa.md).
//
// Written here rather than taken from a package because the whole of it is arithmetic
// over an HMAC that `node:crypto` supplies - there is no block cipher, no key
// derivation and no protocol of our own in this file. What the tests pin is not this
// code's opinion: the RFC's published vectors, and one value produced by a separate
// implementation, both checked in as constants.
//
// The seed is 160 bits, the length RFC 4226 recommends for HMAC-SHA1. Codes are six
// digits and the step is thirty seconds, which is what Google Authenticator, 1Password,
// Authy and every other app default to when a key is typed in by hand.

export const TOTP_DIGITS = 6;
export const TOTP_STEP_SECONDS = 30;
/** Steps either side of the current one that are accepted, so a phone a few seconds
 * off still works. One step is 30 s; two is a whole minute, which is not drift. */
export const TOTP_DRIFT_STEPS = 1;
export const TOTP_SECRET_BYTES = 20;

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** RFC 4648 base32, no padding. This is the form an authenticator app accepts when
 * someone types the key in by hand, and the form an otpauth:// URI carries. */
export const base32Encode = (bytes: Buffer): string => {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
};

/** Throws on a character outside the alphabet rather than skipping it: a key typed with
 * an O instead of a zero is a different key, and a decoder that guessed would verify
 * against a secret nobody enrolled. Spaces, dashes and padding are ignored because a
 * person copying a key adds them. */
export const base32Decode = (input: string): Buffer => {
  const cleaned = String(input ?? "")
    .toUpperCase()
    .replace(/[\s-]/g, "")
    .replace(/=+$/, "");
  if (!cleaned) throw new Error("base32 value is empty");
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of cleaned) {
    const index = ALPHABET.indexOf(char);
    if (index === -1) throw new Error("base32 value carries a character outside the alphabet");
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
};

export const generateTotpSecret = (): string => base32Encode(crypto.randomBytes(TOTP_SECRET_BYTES));

/** The time step a moment falls in. Integer division on purpose: the counter is a whole
 * number of thirty-second windows since the epoch, never a fraction of one. */
export const totpStepAt = (atMs: number): number => Math.floor(atMs / 1000 / TOTP_STEP_SECONDS);

/** RFC 4226 HOTP: HMAC-SHA1 over the counter, dynamic truncation, then the last six
 * digits of the 31-bit result. */
export const hotpValue = (key: Buffer, counter: number, digits: number = TOTP_DIGITS): string => {
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const digest = crypto.createHmac("sha1", key).update(message).digest();
  const offset = digest[digest.length - 1] & 0x0f;
  const binary =
    ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff);
  return String(binary % 10 ** digits).padStart(digits, "0");
};

export const totpAt = (secret: string, atMs: number): string =>
  hotpValue(base32Decode(secret), totpStepAt(atMs));

export type TotpCheck = { ok: true; step: number } | { ok: false };

/** Six digits, or null. Anything else is not a code: refusing it here keeps a body of
 * arbitrary text from reaching the comparison at all. */
export const normaliseTotpCode = (raw: unknown): string | null => {
  const digits = String(raw ?? "").replace(/[\s-]/g, "");
  return /^\d{6}$/.test(digits) ? digits : null;
};

const sameDigits = (a: string, b: string): boolean => {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && crypto.timingSafeEqual(left, right);
};

/**
 * Does this code belong to this seed, now?
 *
 * The step it matched is returned with the answer, because the caller records it: a code
 * that verified once must not verify again inside its own window, and only the step
 * number can say whether the code being presented is the one just used.
 */
export const checkTotp = (
  secret: string,
  code: string,
  options: { atMs?: number; drift?: number } = {},
): TotpCheck => {
  const digits = normaliseTotpCode(code);
  if (!digits) return { ok: false };
  let key: Buffer;
  try {
    key = base32Decode(secret);
  } catch {
    return { ok: false };
  }
  const current = totpStepAt(options.atMs ?? Date.now());
  const drift = options.drift ?? TOTP_DRIFT_STEPS;
  for (let offset = -drift; offset <= drift; offset += 1) {
    const step = current + offset;
    if (step < 0) continue;
    if (sameDigits(hotpValue(key, step), digits)) return { ok: true, step };
  }
  return { ok: false };
};

/** The URI an authenticator app reads from a link, or from a QR code someone else
 * renders. The parameters are explicit so an app cannot fall back to a default that
 * disagrees with this file. */
export const otpauthUri = (input: { secret: string; account: string; issuer: string }): string => {
  const label = `${encodeURIComponent(input.issuer)}:${encodeURIComponent(input.account)}`;
  const query = new URLSearchParams({
    secret: input.secret,
    issuer: input.issuer,
    algorithm: "SHA1",
    digits: String(TOTP_DIGITS),
    period: String(TOTP_STEP_SECONDS),
  });
  return `otpauth://totp/${label}?${query.toString()}`;
};
