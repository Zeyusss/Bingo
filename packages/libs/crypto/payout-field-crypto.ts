// Field-level encryption for the identifiers a payout destination carries.
//
// A wallet number, an IBAN, a national ID and a PayPal address are all PII, and the payout
// tables are the one place in this tree that holds them. Disk-level encryption is not the
// answer on its own: a backup, a replica, a database console or a stray `find` would still
// hand over plaintext. So the identifier is encrypted before it is written, and what the
// database holds is a ciphertext plus two derived values that are safe to keep:
//
//   the ciphertext      AES-256-GCM, one random IV per value, the auth tag stored with it.
//                       A tampered or truncated value fails to open rather than decrypting
//                       to something else.
//   the last four       for display, produced from the plaintext at write time.
//   the hash            HMAC-SHA256 under a separate derived key, so two destinations for
//                       the same wallet group together for the recipient's daily and
//                       monthly caps without the plaintext ever being comparable.
//
// The key comes from PAYOUT_FIELD_KEY and never from the database, so a dump of the
// database alone does not open it. Nothing here logs, throws with, or returns plaintext in
// a message: the failures name the field and the reason and nothing else.
import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from "crypto";

const ALGORITHM = "aes-256-gcm";
const IV_BYTES = 12;
const TAG_BYTES = 16;

/**
 * The 32-byte key, read once per process.
 *
 * A missing or malformed key is a configuration error and is thrown as one - the
 * alternative, falling back to something, would encrypt with a key nobody chose.
 */
const keyOf = (): Buffer => {
  const raw = String(process.env.PAYOUT_FIELD_KEY ?? "").trim();
  if (!raw) throw new Error("PAYOUT_FIELD_KEY is not set: payout identifiers cannot be encrypted.");
  const key = /^[0-9a-fA-F]{64}$/.test(raw) ? Buffer.from(raw, "hex") : Buffer.from(raw, "base64");
  if (key.length !== 32) {
    throw new Error("PAYOUT_FIELD_KEY must decode to 32 bytes: payout identifiers cannot be encrypted.");
  }
  return key;
};

/** A separate key for the hash, derived so one key is never used for two jobs. */
const hashKeyOf = (): Buffer => createHmac("sha256", keyOf()).update("payout-identifier-hash").digest();

/** Encrypt one identifier. The result is `iv.tag.ciphertext`, all base64url. */
export const encryptIdentifier = (plaintext: string): string => {
  const value = String(plaintext ?? "");
  if (value.length === 0) throw new Error("Nothing to encrypt: the payout identifier is empty.");
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, keyOf(), iv);
  const body = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [iv, tag, body].map((part) => part.toString("base64url")).join(".");
};

/** Open one identifier. A value that does not authenticate throws, and says only that. */
export const decryptIdentifier = (sealed: string): string => {
  const parts = String(sealed ?? "").split(".");
  if (parts.length !== 3) throw new Error("The stored payout identifier is not in the expected shape.");
  const [iv, tag, body] = parts.map((part) => Buffer.from(part, "base64url"));
  if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
    throw new Error("The stored payout identifier is not in the expected shape.");
  }
  const decipher = createDecipheriv(ALGORITHM, keyOf(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8");
};

/**
 * The grouping value for one identifier: deterministic, and useless without the key.
 *
 * It has no opinion about formatting, and that is deliberate rather than an omission: the
 * caller passes the canonical form (`canonicalIdentifierOf` in packages/utils/
 * seller-payout-destinations.ts), because this module cannot know that "010 1234 5678" and
 * "01012345678" are one wallet and the payout rails can. Trimming is all that happens here,
 * so a caller that hands over a typed value gets a key for that string and not for the wallet.
 */
export const identifierHashOf = (plaintext: string): string =>
  createHmac("sha256", hashKeyOf()).update(String(plaintext ?? "").trim()).digest("hex");

/** Two hashes compared without leaking where they differ. */
export const sameIdentifier = (a: string, b: string): boolean => {
  const left = Buffer.from(String(a ?? ""));
  const right = Buffer.from(String(b ?? ""));
  return left.length === right.length && timingSafeEqual(left, right);
};

/** The last four characters, for display. Empty for a value too short to show any. */
export const lastFourOf = (plaintext: string): string => {
  const value = String(plaintext ?? "").trim();
  return value.length <= 4 ? "" : value.slice(-4);
};
