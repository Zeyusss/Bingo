import crypto from "node:crypto";

// Where the admin account's authenticator seed is kept, and how it is sealed.
//
// A TOTP seed is a bearer second factor: anyone holding it can produce valid codes. A
// database dump must therefore not be enough to become an admin, so the seed is stored
// AES-256-GCM sealed, with a random IV per write kept beside the ciphertext and the tag
// checked on the way out - a modified row fails to open instead of producing a secret.
//
// The key, in order of preference:
//
//   ADMIN_TOTP_KEY         when set. 32 bytes as 64 hex characters or base64. Set it
//                          before rotating ACCESS_TOKEN_SECRET: the fallback below is
//                          derived from that secret, so rotating it would invalidate
//                          every enrolment and each admin would need the reset script.
//   ACCESS_TOKEN_SECRET    otherwise, through HKDF with a fixed salt and label. No new
//                          deploy variable is required, which matters on a launch where a
//                          forgotten variable is a service that will not boot - and the
//                          trust domain does not widen, because whoever holds that secret
//                          can already mint an admin token.
//
// Nothing here is logged, returned by a read or put in an error message: the only values
// that leave this file are the sealed form, or the plaintext to the one function that
// verifies a code against it.

const VERSION = "v1";
const HKDF_SALT = "bingo-admin-totp";
const HKDF_LABEL = "bingo/admin-totp/v1";

export type TotpKeySource = "ADMIN_TOTP_KEY" | "ACCESS_TOKEN_SECRET";

export const adminTotpKeySource = (): TotpKeySource =>
  (process.env.ADMIN_TOTP_KEY ?? "").trim() ? "ADMIN_TOTP_KEY" : "ACCESS_TOKEN_SECRET";

export const adminTotpKey = (): Buffer => {
  const explicit = (process.env.ADMIN_TOTP_KEY ?? "").trim();
  if (explicit) {
    const key = /^[0-9a-fA-F]{64}$/.test(explicit)
      ? Buffer.from(explicit, "hex")
      : Buffer.from(explicit, "base64");
    if (key.length !== 32) {
      throw new Error(
        "ADMIN_TOTP_KEY must be 32 bytes: 64 hex characters, or base64 that decodes to 32 bytes",
      );
    }
    return key;
  }
  const secret = process.env.ACCESS_TOKEN_SECRET;
  if (!secret) {
    throw new Error(
      "The admin second factor cannot be sealed: set ADMIN_TOTP_KEY, or ACCESS_TOKEN_SECRET to derive one from",
    );
  }
  return Buffer.from(
    crypto.hkdfSync("sha256", Buffer.from(secret, "utf8"), Buffer.from(HKDF_SALT, "utf8"), Buffer.from(HKDF_LABEL, "utf8"), 32),
  );
};

/** Boot-time check: a key that cannot be resolved stops the service here, naming the
 * variable, rather than at the first enrolment. */
export const assertAdminTotpKeyUsable = (): TotpKeySource => {
  adminTotpKey();
  return adminTotpKeySource();
};

/**
 * What this key is, in a form that can be compared and cannot be reversed.
 *
 * Written to the database at the first boot and compared at every boot
 * (apps/auth-service/src/utils/admin-mfa-key.ts), so a key that no longer matches the one the
 * deployment enrolled with fails /ready and refuses every admin sign-in with the sentence that
 * names the cause, instead of each admin discovering it at their own sign-in.
 */
export const adminTotpKeyFingerprint = (key: Buffer = adminTotpKey()): string =>
  crypto.createHmac("sha256", key).update("bingo/admin-totp-key-fingerprint/v1").digest("hex");

export const sealAdminSecret = (secret: string, key: Buffer = adminTotpKey()): string => {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [VERSION, iv.toString("base64"), tag.toString("base64"), ciphertext.toString("base64")].join(".");
};

/** Throws when the row was sealed with another key, or was modified. The caller answers
 * that as "the enrolment has to be done again", never with the error text. */
export const openAdminSecret = (sealed: string, key: Buffer = adminTotpKey()): string => {
  const parts = String(sealed ?? "").split(".");
  if (parts.length !== 4 || parts[0] !== VERSION) {
    throw new Error("sealed admin secret is not in the shape this build writes");
  }
  const [, iv, tag, ciphertext] = parts;
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64"));
  decipher.setAuthTag(Buffer.from(tag, "base64"));
  const plain = Buffer.concat([decipher.update(Buffer.from(ciphertext, "base64")), decipher.final()]);
  return plain.toString("utf8");
};
