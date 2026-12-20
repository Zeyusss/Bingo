import { NextFunction, Request, Response } from "express";
import * as jwt from "jsonwebtoken";
import bcrypt from "bcryptjs";
import prisma from "@packages/libs/prisma";
import redis from "@packages/libs/redis";
import { writeAuditLog, reportAuditFailure } from "@packages/libs/audit/audit-log";
import { REFRESH_COOKIE_BY_ROLE } from "@packages/libs/auth/cookie-options";
import { sessionFromRefreshToken, recordRecentAdminMfa, recentAdminMfaAt } from "@packages/libs/auth/recent-reauth";
import {
  ADMIN_PASSWORD_METHOD,
  ADMIN_RECOVERY_METHOD,
  ADMIN_TOTP_METHOD,
  ADMIN_STEP_UP_WINDOW_MINUTES,
  RECOVERY_CODE_COUNT,
  formatRecoveryCode,
  generateRecoveryCodes,
  normaliseRecoveryCode,
  recoveryCodeHash,
  type AdminAuthMethod,
} from "@packages/libs/auth/admin-mfa";
import { checkTotp, generateTotpSecret, otpauthUri } from "@packages/libs/auth/totp";
import { openAdminSecret, sealAdminSecret } from "@packages/libs/auth/secret-box";
import { signAccessToken } from "../../utils/access-token";
import { issueRefreshToken, revokeAllRefreshTokens } from "../../utils/refresh-tokens";
import { endStraySessionsAfterWrite } from "../../utils/end-sessions";
import { tokenVersionBump } from "../../utils/token-version-guard";
import { DUMMY_PASSWORD_HASH } from "../../utils/dummy-password-hash";
import {
  MFA_CHALLENGE_TTL_SECONDS,
  clearMfaChallenge,
  countMfaChallengeFailure,
  readMfaChallenge,
} from "../../utils/mfa-challenge";
import {
  MFA_CHALLENGE_COOKIE,
  clearAuthCookies,
  clearMfaChallengeCookie,
  setAccessCookie,
  setRefreshCookie,
} from "../../utils/cookies/setCookie";
import { unusedRecoveryCodeFor, unusedRecoveryCodesFor } from "../../utils/admin-mfa-filters";
import { recordSealingKeyFingerprint } from "../../utils/admin-mfa-key";

// The admin account's second factor: enrolment, the two ways to present a code, the
// short step-up the money routes ask for, and the two factor changes the security page
// offers (docs/security/admin-2fa.md).
//
// Every route in this file that runs before a session exists takes its authority from a
// challenge cookie (utils/mfa-challenge.ts) and nothing else. Every route that runs inside
// a session is mounted behind isAuthenticated + isAdmin + the CSRF check, so the admin
// identity and the second factor have already been proved once; what those routes add is
// the password (for a factor change) and a fresh code (for the money routes).
//
// The seed never leaves this file in a readable form except to the operator who is
// enrolling it, once. No response, log line or error message carries it, and the sealed
// form is the only thing written to the database.

const ISSUER = "Bingo";

type AdminRow = {
  id: string;
  email: string;
  name?: string | null;
  role: string;
  password?: string | null;
  tokenVersion?: number | null;
  isBlocked?: boolean;
  isDeleted?: boolean;
  totpSecretSealed?: string | null;
  totpEnrolledAt?: Date | null;
  totpPendingSealed?: string | null;
  totpPendingAt?: Date | null;
};

const loadAdmin = async (id: string): Promise<AdminRow | null> => {
  const user = (await prisma.users.findUnique({ where: { id } })) as AdminRow | null;
  if (!user) return null;
  if (user.role !== "admin" || user.isBlocked || user.isDeleted) return null;
  return user;
};

/** An audit row for every factor change and every recovery-code use. Never throws: the
 * action has happened by the time this runs, and a 500 here would tell the operator it
 * did not. */
const auditMfa = async (
  req: Request,
  action: string,
  adminId: string,
  metadata: Record<string, unknown> = {},
): Promise<void> => {
  try {
    await writeAuditLog({
      actorType: "admin",
      actorId: adminId,
      action,
      targetType: "admin",
      targetId: adminId,
      metadata,
      requestId: (req as any)?.requestId,
    });
  } catch (error) {
    reportAuditFailure("Failed to write admin second-factor audit row", action, error);
  }
};

const passwordMatches = async (user: AdminRow, password: unknown): Promise<boolean> => {
  const stored = typeof user.password === "string" && user.password.length > 0 ? user.password : null;
  const typed = typeof password === "string" ? password : "";
  // The compare runs even with no hash on the row, so a response time does not answer
  // whether this account has a password at all.
  const ok = await bcrypt.compare(typed, stored ?? DUMMY_PASSWORD_HASH);
  return Boolean(stored) && ok;
};

/**
 * The session a verified code starts.
 *
 * The methods are the whole record of what this session proved: a refresh copies them, so
 * nothing later can add one. The recent-code marker is written for the new session here,
 * because the operator just entered one - being asked again on the first money action of a
 * fresh sign-in is the kind of friction that gets a factor switched off.
 */
const startAdminSession = async (
  res: Response,
  user: AdminRow,
  methods: AdminAuthMethod[],
): Promise<void> => {
  clearAuthCookies(res);
  clearMfaChallengeCookie(res);
  const access = signAccessToken(user.id, "admin", user.tokenVersion, methods);
  const refresh = await issueRefreshToken(user.id, "admin", user.tokenVersion, methods);
  setRefreshCookie(res, "admin", refresh);
  setAccessCookie(res, "admin", access);
  const jti = (jwt.decode(refresh) as { jti?: string } | null)?.jti;
  if (jti) {
    try {
      await recordRecentAdminMfa({ role: "admin", id: user.id, jti });
    } catch {
      // The marker is an optimisation for the next fifteen minutes, not part of signing
      // in. A Redis refusal here must not cost the operator their session; the money
      // routes will ask for a code, which is the safe direction.
    }
  }
};

const adminPayload = (user: AdminRow) => ({ id: user.id, email: user.email, name: user.name });

/** One answer for "that code did not work", whatever was wrong with it: a wrong code, a
 * code for the wrong account and a code from the future are not distinguished, because
 * the distinction only helps someone guessing. */
const codeRefused = (res: Response) =>
  res.status(400).json({
    message: "That code did not match. Check your authenticator app and try again.",
    code: "MFA_CODE_WRONG",
  });

const challengeExpired = (res: Response) =>
  res.status(401).json({
    message: "Your sign-in timed out. Enter your password again.",
    code: "MFA_CHALLENGE_EXPIRED",
  });

/** A TOTP code that verified must not verify again inside its own window: the step it
 * matched is recorded for ninety seconds, and a code from the same step or an older one is
 * refused. Two tabs, or one code read off a shoulder, both hit this. */
const claimTotpStep = async (userId: string, step: number): Promise<boolean> => {
  const key = `admin-totp-step:${userId}`;
  const acquired = await redis.set(key, String(step), "EX", 90, "NX");
  if (acquired) return true;
  const current = await redis.get(key);
  if (current && Number(current) >= step) return false;
  await redis.set(key, String(step), "EX", 90);
  return true;
};

// ---------------------------------------------------------------- enrolment

/**
 * Step one of a first enrolment: mint a seed and show it to the operator.
 *
 * The seed is stored as pending and opens nothing. Only a code derived from it, sent back
 * to the confirm route, turns it into this account's factor - so a page that was closed
 * after the key was shown leaves an account that still needs a password and a code, never
 * one that is half-enrolled.
 */
export const startAdminTotpEnrolment = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const challenge = await readMfaChallenge((req as any).cookies?.[MFA_CHALLENGE_COOKIE], "enrol");
    if (!challenge) return challengeExpired(res);
    const user = await loadAdmin(challenge.sub);
    if (!user) return challengeExpired(res);
    if (Number(user.tokenVersion ?? 0) !== challenge.tv) return challengeExpired(res);
    if (user.totpEnrolledAt && user.totpSecretSealed) {
      return res.status(409).json({
        message: "This account already has an authenticator. Sign in with a code, or replace it from the security page.",
        code: "MFA_ALREADY_ENROLLED",
      });
    }

    const secret = generateTotpSecret();
    await prisma.users.update({
      where: { id: user.id },
      data: { totpPendingSealed: sealAdminSecret(secret), totpPendingAt: new Date() },
    });
    return res.status(200).json({
      secret,
      otpauthUri: otpauthUri({ secret, account: user.email, issuer: ISSUER }),
      account: user.email,
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * Step two: a code from the new authenticator makes the seed the account's factor.
 *
 * The session this starts is the operator's proof of the whole enrolment, and every
 * session that existed before it is killed: a factor change is a change to how this
 * account proves itself, so a session minted while there was no factor must not keep
 * working beside one that has it. The account's token version is what does that.
 */
export const confirmAdminTotpEnrolment = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const challenge = await readMfaChallenge((req as any).cookies?.[MFA_CHALLENGE_COOKIE], "enrol");
    if (!challenge) return challengeExpired(res);
    const user = await loadAdmin(challenge.sub);
    if (!user) return challengeExpired(res);
    if (Number(user.tokenVersion ?? 0) !== challenge.tv) return challengeExpired(res);
    if (!user.totpPendingSealed) return challengeExpired(res);

    let pending: string;
    try {
      pending = openAdminSecret(user.totpPendingSealed);
    } catch {
      await clearMfaChallenge(challenge.jti);
      clearMfaChallengeCookie(res);
      return res.status(409).json({
        message: "This enrolment cannot be read on this deployment. Start again from the sign-in screen.",
        code: "MFA_ENROLMENT_UNREADABLE",
      });
    }

    const check = checkTotp(pending, String((req.body ?? {}).code ?? ""));
    if (!check.ok) {
      const survives = await countMfaChallengeFailure(challenge.jti, MFA_CHALLENGE_TTL_SECONDS.enrol);
      if (!survives) clearMfaChallengeCookie(res);
      return codeRefused(res);
    }

    const codes = generateRecoveryCodes();
    // Every session of this account ends before the bump, not after it: a refresh token hands
    // out an access token carrying the row's current version, so a revoke that runs after the
    // write leaves a window in which a session refreshes straight back in with the new one. A
    // revoke that fails here leaves the factor unchanged, so the admin retries rather than
    // ending up enrolled with sessions still able to renew.
    await revokeAllRefreshTokens("admin", user.id);
    const updated = (await prisma.users.update({
      where: { id: user.id },
      data: {
        totpSecretSealed: sealAdminSecret(pending),
        totpEnrolledAt: new Date(),
        totpPendingSealed: null,
        totpPendingAt: null,
        tokenVersion: tokenVersionBump(user),
      },
    })) as AdminRow;
    // A sign-in that landed between the revoke and this write has a refresh key the scan above
    // already passed: end it too, best effort.
    await endStraySessionsAfterWrite("admin", user.id);

    await replaceRecoveryCodes(user.id, codes);
    // The key that sealed this seed, recorded once per deployment so the next boot can tell
    // whether it still holds the same one (utils/admin-mfa-key.ts).
    await recordSealingKeyFingerprint();
    await clearMfaChallenge(challenge.jti);
    await startAdminSession(res, updated, [ADMIN_PASSWORD_METHOD, ADMIN_TOTP_METHOD]);
    await auditMfa(req, "admin.mfa_enrolled", user.id, { recoveryCodes: codes.length });

    return res.status(200).json({
      message: "Your authenticator is set up.",
      user: adminPayload(updated),
      recoveryCodes: codes.map(formatRecoveryCode),
    });
  } catch (error) {
    return next(error);
  }
};

const replaceRecoveryCodes = async (userId: string, codes: string[]): Promise<void> => {
  // The old set goes before the new one lands: a code from a set the operator has
  // replaced must not still open the account, and the screen that shows ten codes is
  // only true if ten is what exists.
  await prisma.admin_recovery_codes.deleteMany({ where: { userId } });
  await prisma.admin_recovery_codes.createMany({
    data: codes.map((code) => ({ userId, codeHash: recoveryCodeHash(code, userId) })),
  });
};

// ---------------------------------------------------------------- signing in

/** The code from an authenticator app, against the account's sealed seed. */
export const verifyAdminTotp = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const challenge = await readMfaChallenge((req as any).cookies?.[MFA_CHALLENGE_COOKIE], "verify");
    if (!challenge) return challengeExpired(res);
    const user = await loadAdmin(challenge.sub);
    if (!user) return challengeExpired(res);
    if (Number(user.tokenVersion ?? 0) !== challenge.tv) return challengeExpired(res);
    if (!user.totpEnrolledAt || !user.totpSecretSealed) {
      return res.status(409).json({
        message: "This account has no authenticator yet. Sign in again to set one up.",
        code: "MFA_NOT_ENROLLED",
      });
    }

    let secret: string;
    try {
      secret = openAdminSecret(user.totpSecretSealed);
    } catch {
      await clearMfaChallenge(challenge.jti);
      clearMfaChallengeCookie(res);
      return res.status(409).json({
        message: "This account's authenticator cannot be read on this deployment. Ask for the second factor to be reset.",
        code: "MFA_ENROLMENT_UNREADABLE",
      });
    }

    const check = checkTotp(secret, String((req.body ?? {}).code ?? ""));
    if (!check.ok) {
      const survives = await countMfaChallengeFailure(challenge.jti, MFA_CHALLENGE_TTL_SECONDS.verify);
      if (!survives) clearMfaChallengeCookie(res);
      return codeRefused(res);
    }
    if (!(await claimTotpStep(user.id, check.step))) {
      return res.status(401).json({
        message: "That code has already been used. Wait for the next one.",
        code: "MFA_CODE_REPLAYED",
      });
    }

    await clearMfaChallenge(challenge.jti);
    await startAdminSession(res, user, [ADMIN_PASSWORD_METHOD, ADMIN_TOTP_METHOD]);
    await auditMfa(req, "admin.mfa_verified", user.id);
    return res.status(200).json({ message: "Signed in.", user: adminPayload(user) });
  } catch (error) {
    return next(error);
  }
};

/** A recovery code, for the sign-in where the phone is gone. One use, then it is spent. */
export const verifyAdminRecoveryCode = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const challenge = await readMfaChallenge((req as any).cookies?.[MFA_CHALLENGE_COOKIE], "verify");
    if (!challenge) return challengeExpired(res);
    const user = await loadAdmin(challenge.sub);
    if (!user) return challengeExpired(res);
    if (Number(user.tokenVersion ?? 0) !== challenge.tv) return challengeExpired(res);

    const typed = normaliseRecoveryCode((req.body ?? {}).code);
    if (!typed) return codeRefused(res);

    const row = await prisma.admin_recovery_codes.findFirst({
      where: unusedRecoveryCodeFor(user.id, recoveryCodeHash(typed, user.id)),
    });
    if (!row) {
      const survives = await countMfaChallengeFailure(challenge.jti, MFA_CHALLENGE_TTL_SECONDS.verify);
      if (!survives) clearMfaChallengeCookie(res);
      return codeRefused(res);
    }

    // Spent by a conditional write, so two browsers presenting the same code produce one
    // session: the second update matches nothing and is refused.
    const spent = await prisma.admin_recovery_codes.updateMany({
      where: unusedRecoveryCodeFor(user.id, recoveryCodeHash(typed, user.id)),
      data: { usedAt: new Date() },
    });
    if (spent.count !== 1) return codeRefused(res);

    const left = await prisma.admin_recovery_codes.count({ where: unusedRecoveryCodesFor(user.id) });

    await clearMfaChallenge(challenge.jti);
    await startAdminSession(res, user, [ADMIN_PASSWORD_METHOD, ADMIN_RECOVERY_METHOD]);
    await auditMfa(req, "admin.mfa_recovery_used", user.id, { remaining: left });
    return res.status(200).json({
      message: "Signed in with a recovery code.",
      user: adminPayload(user),
      recoveryCodesLeft: left,
    });
  } catch (error) {
    return next(error);
  }
};

// ---------------------------------------------------------------- inside a session

/** What the security page shows: whether a factor is set, and how many recovery codes are
 * left. A screen that cannot answer the second question leaves an operator to discover
 * they have none at the moment they need one. */
export const adminMfaStatus = async (req: any, res: Response, next: NextFunction) => {
  try {
    const user = req.user as AdminRow;
    const recoveryCodesLeft = await prisma.admin_recovery_codes.count({
      where: unusedRecoveryCodesFor(user.id),
    });
    const session = sessionFromRefreshToken(req.cookies?.[REFRESH_COOKIE_BY_ROLE.admin]);
    let stepUpUntil: string | null = null;
    if (session && session.role === "admin" && session.id === String(user.id)) {
      try {
        const at = await recentAdminMfaAt(session);
        if (at) {
          stepUpUntil = new Date(at.getTime() + ADMIN_STEP_UP_WINDOW_MINUTES * 60 * 1000).toISOString();
        }
      } catch {
        // Unknown, and the page says so by leaving it null: the money routes will ask
        // for a code either way.
      }
    }
    return res.status(200).json({
      enrolled: Boolean(user.totpEnrolledAt),
      enrolledAt: user.totpEnrolledAt ?? null,
      recoveryCodesLeft,
      stepUpUntil,
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * A code entered inside a session, for the money routes.
 *
 * The guard on those routes (packages/middleware/requireRecentAdminMfa.ts) reads the
 * marker this writes. A recovery code is accepted here too: an operator whose phone died
 * mid-shift can still finish the withdrawal they were in the middle of, and every use is
 * audited and spends a code.
 */
export const adminStepUp = async (req: any, res: Response, next: NextFunction) => {
  try {
    const user = req.user as AdminRow;
    const session = sessionFromRefreshToken(req.cookies?.[REFRESH_COOKIE_BY_ROLE.admin]);
    if (!session || session.role !== "admin" || session.id !== String(user.id)) {
      return res.status(401).json({
        message: "Your session has ended. Sign in again.",
        code: "SESSION_MISSING",
      });
    }

    const code = String((req.body ?? {}).code ?? "");
    const typedRecovery = normaliseRecoveryCode(code);
    let method: "totp" | "recovery" | null = null;

    if (typedRecovery) {
      const row = await prisma.admin_recovery_codes.findFirst({
        where: unusedRecoveryCodeFor(user.id, recoveryCodeHash(typedRecovery, user.id)),
      });
      if (row) {
        const spent = await prisma.admin_recovery_codes.updateMany({
          where: unusedRecoveryCodeFor(user.id, recoveryCodeHash(typedRecovery, user.id)),
          data: { usedAt: new Date() },
        });
        if (spent.count === 1) method = "recovery";
      }
    } else if (user.totpSecretSealed) {
      let secret: string | null = null;
      try {
        secret = openAdminSecret(user.totpSecretSealed);
      } catch {
        secret = null;
      }
      if (secret) {
        const check = checkTotp(secret, code);
        if (check.ok && (await claimTotpStep(user.id, check.step))) method = "totp";
      }
    }

    if (!method) return codeRefused(res);

    await recordRecentAdminMfa(session);
    await auditMfa(req, "admin.step_up", user.id, { method });
    return res.status(200).json({
      message: "Confirmed.",
      until: new Date(Date.now() + ADMIN_STEP_UP_WINDOW_MINUTES * 60 * 1000).toISOString(),
    });
  } catch (error) {
    return next(error);
  }
};

// ---------------------------------------------------------------- factor changes

/**
 * Replacing the authenticator, step one: a new seed, shown once.
 *
 * The password is required and the code is not, because the ordinary reason to be here is
 * a phone that is gone. The session already carries a factor from sign-in, so this is not
 * a way past one - and the seed opens nothing until a code from it confirms it.
 */
export const startAdminTotpReplacement = async (req: any, res: Response, next: NextFunction) => {
  try {
    const user = req.user as AdminRow;
    if (!(await passwordMatches(user, (req.body ?? {}).password))) {
      return res.status(403).json({
        message: "That password did not match.",
        code: "PASSWORD_WRONG",
      });
    }
    const secret = generateTotpSecret();
    await prisma.users.update({
      where: { id: user.id },
      data: { totpPendingSealed: sealAdminSecret(secret), totpPendingAt: new Date() },
    });
    return res.status(200).json({
      secret,
      otpauthUri: otpauthUri({ secret, account: user.email, issuer: ISSUER }),
      account: user.email,
    });
  } catch (error) {
    return next(error);
  }
};

/** Replacing it, step two: a code from the new app makes it the account's factor, issues a
 * fresh set of recovery codes and ends every other session. */
export const confirmAdminTotpReplacement = async (req: any, res: Response, next: NextFunction) => {
  try {
    const user = req.user as AdminRow;
    if (!(await passwordMatches(user, (req.body ?? {}).password))) {
      return res.status(403).json({ message: "That password did not match.", code: "PASSWORD_WRONG" });
    }
    if (!user.totpPendingSealed) {
      return res.status(409).json({
        message: "There is no new authenticator waiting. Start again.",
        code: "MFA_ENROLMENT_MISSING",
      });
    }
    let pending: string;
    try {
      pending = openAdminSecret(user.totpPendingSealed);
    } catch {
      return res.status(409).json({
        message: "This enrolment cannot be read on this deployment. Start again.",
        code: "MFA_ENROLMENT_UNREADABLE",
      });
    }
    const check = checkTotp(pending, String((req.body ?? {}).code ?? ""));
    if (!check.ok) return codeRefused(res);

    const codes = generateRecoveryCodes();
    // Before the bump, for the reason the enrolment path gives: a revoke after it leaves a
    // session able to refresh into a token carrying the new version.
    await revokeAllRefreshTokens("admin", user.id);
    const updated = (await prisma.users.update({
      where: { id: user.id },
      data: {
        totpSecretSealed: sealAdminSecret(pending),
        totpEnrolledAt: user.totpEnrolledAt ?? new Date(),
        totpPendingSealed: null,
        totpPendingAt: null,
        tokenVersion: tokenVersionBump(user),
      },
    })) as AdminRow;
    await endStraySessionsAfterWrite("admin", user.id);

    await replaceRecoveryCodes(user.id, codes);
    await recordSealingKeyFingerprint();
    await startAdminSession(res, updated, [ADMIN_PASSWORD_METHOD, ADMIN_TOTP_METHOD]);
    await auditMfa(req, "admin.mfa_replaced", user.id, { recoveryCodes: codes.length });

    return res.status(200).json({
      message: "Your authenticator has been replaced.",
      user: adminPayload(updated),
      recoveryCodes: codes.map(formatRecoveryCode),
    });
  } catch (error) {
    return next(error);
  }
};

/** A fresh set of recovery codes, for an operator running low. Password and a current code
 * both, because this is the material that opens the account when the phone is gone. */
export const regenerateAdminRecoveryCodes = async (req: any, res: Response, next: NextFunction) => {
  try {
    const user = req.user as AdminRow;
    if (!(await passwordMatches(user, (req.body ?? {}).password))) {
      return res.status(403).json({ message: "That password did not match.", code: "PASSWORD_WRONG" });
    }
    if (!user.totpSecretSealed) {
      return res.status(409).json({ message: "This account has no authenticator.", code: "MFA_NOT_ENROLLED" });
    }
    let secret: string;
    try {
      secret = openAdminSecret(user.totpSecretSealed);
    } catch {
      return res.status(409).json({
        message: "This account's authenticator cannot be read on this deployment.",
        code: "MFA_ENROLMENT_UNREADABLE",
      });
    }
    const check = checkTotp(secret, String((req.body ?? {}).code ?? ""));
    if (!check.ok) return codeRefused(res);
    if (!(await claimTotpStep(user.id, check.step))) {
      return res.status(401).json({
        message: "That code has already been used. Wait for the next one.",
        code: "MFA_CODE_REPLAYED",
      });
    }

    const codes = generateRecoveryCodes();
    // New codes are a factor change: every session of this account ends before the bump, so
    // none of them can refresh into a token that outlives the codes it was signed in with.
    await revokeAllRefreshTokens("admin", user.id);
    const updated = (await prisma.users.update({
      where: { id: user.id },
      data: { tokenVersion: tokenVersionBump(user) },
    })) as AdminRow;
    await endStraySessionsAfterWrite("admin", user.id);
    await replaceRecoveryCodes(user.id, codes);
    await startAdminSession(res, updated, [ADMIN_PASSWORD_METHOD, ADMIN_TOTP_METHOD]);
    await auditMfa(req, "admin.mfa_recovery_codes_issued", user.id, { count: RECOVERY_CODE_COUNT });

    return res.status(200).json({
      message: "New recovery codes issued.",
      user: adminPayload(updated),
      recoveryCodes: codes.map(formatRecoveryCode),
    });
  } catch (error) {
    return next(error);
  }
};
