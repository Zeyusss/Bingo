import crypto from "node:crypto";

// The admin account's second factor, as claims and as one-time codes
// (docs/security/admin-2fa.md).
//
// The claim is what a session carries: `amr`, the authentication methods that produced
// it. It is written into the access token and the refresh token together, and the refresh
// handler copies it, so a session cannot upgrade itself by refreshing - a session that
// proved a password only stays that.
//
// Read by the shared isAdmin guard, which every admin route in every service carries, and
// by verifyAccessTokenWithDb, which is what the admin log socket authenticates with. One
// helper, so the two cannot disagree about which methods count.

export const ADMIN_PASSWORD_METHOD = "pwd";
export const ADMIN_TOTP_METHOD = "totp";
export const ADMIN_RECOVERY_METHOD = "recovery";

export type AdminAuthMethod = "pwd" | "totp" | "recovery";

/** The methods that satisfy the factor. A recovery code counts: it is the way back in
 * for a lost device, and a session it minted is exactly as proved as one from a code. */
export const ADMIN_SECOND_FACTOR_METHODS: readonly string[] = [ADMIN_TOTP_METHOD, ADMIN_RECOVERY_METHOD];

export const adminSecondFactorOf = (methods?: readonly string[] | null): string | null => {
  for (const method of methods ?? []) {
    if (ADMIN_SECOND_FACTOR_METHODS.includes(method)) return method;
  }
  return null;
};

export const adminMfaSatisfied = (methods?: readonly string[] | null): boolean =>
  adminSecondFactorOf(methods) !== null;

/** The refusal code a client acts on by sending the operator to the sign-in screen. */
export const MFA_REQUIRED_CODE = "MFA_REQUIRED";

/** The step-up refusal codes, the same pair the seller's payout-destination guard uses:
 * 403 with a rule to act on, and 503 when the marker could not be read - "we could not
 * check" is never "they re-entered the code". */
export const STEP_UP_REQUIRED_CODE = "REAUTH_REQUIRED";
export const STEP_UP_UNAVAILABLE_CODE = "REAUTH_UNAVAILABLE";

/** How long a code re-entry counts for on the money routes. Long enough to work a queue,
 * short enough that a stolen refresh token is not a money credential. */
export const ADMIN_STEP_UP_WINDOW_MINUTES = 15;

export const RECOVERY_CODE_COUNT = 10;
export const RECOVERY_CODE_LENGTH = 10;

// No I, L, O, 0 or 1: a recovery code is read off a screen and typed on a phone, and the
// pairs a person confuses are exactly those. 31 characters over 10 positions is still
// about 49.6 bits per code, and a code is only usable with the password and only once.
const RECOVERY_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

export const generateRecoveryCodes = (count: number = RECOVERY_CODE_COUNT): string[] => {
  const codes: string[] = [];
  const seen = new Set<string>();
  while (codes.length < count) {
    let code = "";
    for (let i = 0; i < RECOVERY_CODE_LENGTH; i += 1) {
      code += RECOVERY_ALPHABET[crypto.randomInt(RECOVERY_ALPHABET.length)];
    }
    // A duplicate would be a code that can never be used, because the first one retires
    // its hash. Vanishingly unlikely, and one line to make impossible.
    if (seen.has(code)) continue;
    seen.add(code);
    codes.push(code);
  }
  return codes;
};

/** The form a person reads: two groups of five. Normalising strips it back. */
export const formatRecoveryCode = (code: string): string =>
  `${code.slice(0, 5)}-${code.slice(5)}`;

export const normaliseRecoveryCode = (raw: unknown): string | null => {
  const cleaned = String(raw ?? "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
  if (cleaned.length !== RECOVERY_CODE_LENGTH) return null;
  for (const char of cleaned) if (!RECOVERY_ALPHABET.includes(char)) return null;
  return cleaned;
};

/**
 * What is stored for a recovery code: a SHA-256 of the code bound to the account.
 *
 * Not bcrypt. A recovery code is 49 random bits generated here, not a password someone
 * chose, so there is nothing to slow a guess down against - the hash exists so the
 * collection is not a list of working codes, and the binding means a code copied from one
 * account's row cannot be replayed into another's. The lookup is by hash, which is what
 * makes a used-code check one indexed read.
 */
export const recoveryCodeHash = (code: string, userId: string): string => {
  const normalised = normaliseRecoveryCode(code);
  if (!normalised) throw new Error("recovery code is not in the shape this build issues");
  return crypto.createHash("sha256").update(`${userId}:${normalised}`).digest("hex");
};

/**
 * What a guarded route says when a code has not been entered recently enough.
 *
 * The guard is no longer only about money: it is mounted on the case decisions, the seller payout
 * routes, the reconciliation and remittance writes, the delivery-status and dispute routes, the
 * order cancellation, the withdrawal-destination verification, and the two routes that mint an
 * admin (grep `requireRecentAdminMfa` across each app's routes directory). The sentence used to say "before
 * you move money", which was false on the delivery-status change, on a dispute resolution, on an
 * order cancellation and on both admin-minting routes.
 *
 * It is deliberately not a list. The list has grown twice under a sentence that enumerated it, and
 * each growth left the sentence wrong on the newest routes until somebody noticed. It names the
 * three kinds of thing a guarded action changes, and the census lives where the routes are.
 */

export const stepUpRefusal = (input: {
  lastAt?: Date | string | null;
  now?: Date;
}): string | null => {
  const sentence =
    "Enter a code from your authenticator app: this changes money, an order or an admin account. It is good for fifteen minutes.";
  if (!input.lastAt) return sentence;
  const at = input.lastAt instanceof Date ? input.lastAt : new Date(input.lastAt);
  if (Number.isNaN(at.getTime())) return sentence;
  const now = input.now ?? new Date();
  const minutes = (now.getTime() - at.getTime()) / (60 * 1000);
  if (minutes <= ADMIN_STEP_UP_WINDOW_MINUTES) return null;
  return sentence;
};
