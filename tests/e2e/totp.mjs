// TOTP, the way an authenticator app computes it.
//
// The admin account has a second factor now, so a harness that signs in as an admin has to do
// what the person's app does: base32-decode the key the server shows once, then HMAC-SHA1 over
// the thirty-second counter with the RFC 6238 truncation. This is a harness implementation, not
// a second one in the product: the server's own is packages/libs/auth/totp.ts and its vectors are
// pinned in tests/unit/admin-totp.spec.ts.
import crypto from "crypto";

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export const base32Decode = (secret) => {
  const clean = String(secret ?? "")
    .replace(/=+$/, "")
    .replace(/[\s-]+/g, "")
    .toUpperCase();
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (const char of clean) {
    const index = ALPHABET.indexOf(char);
    if (index === -1) throw new Error(`not a base32 character: ${JSON.stringify(char)}`);
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
};

export const totp = (secret, at = Date.now(), step = 30, digits = 6) => {
  const counter = Math.floor(at / 1000 / step);
  const message = Buffer.alloc(8);
  message.writeUInt32BE(Math.floor(counter / 2 ** 32), 0);
  message.writeUInt32BE(counter >>> 0, 4);
  const mac = crypto.createHmac("sha1", base32Decode(secret)).update(message).digest();
  const offset = mac[mac.length - 1] & 0x0f;
  const code =
    ((mac[offset] & 0x7f) << 24) |
    ((mac[offset + 1] & 0xff) << 16) |
    ((mac[offset + 2] & 0xff) << 8) |
    (mac[offset + 3] & 0xff);
  return String(code % 10 ** digits).padStart(digits, "0");
};
