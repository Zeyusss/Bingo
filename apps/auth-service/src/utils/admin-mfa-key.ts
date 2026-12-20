import prisma from "@packages/libs/prisma";
import { adminTotpKeyFingerprint, adminTotpKeySource } from "@packages/libs/auth/secret-box";

// Does the sealing key this process resolved match the one the deployment enrolled with?
//
// A TOTP seed is stored sealed (packages/libs/auth/secret-box.ts). Change the key and every
// sealed seed stops opening - the key comes from ADMIN_TOTP_KEY when it is set and otherwise
// from ACCESS_TOKEN_SECRET through HKDF, so rotating either one does it. Before this check the
// service booted clean after such a rotation and each admin found out at their next sign-in,
// one account at a time, with "this account's authenticator cannot be read on this
// deployment". That is a bounded incident, but a silent one: nothing noticed at the moment it
// happened, and on a small team the first person to notice is the operator who cannot sign in.
//
// So the first enrolment writes a fingerprint of the key it sealed with, and every boot
// compares. Three answers:
//
//   no row        nothing has been enrolled yet. This is the state every new deployment is in,
//                 and it is NOT a mismatch - refusing here would make a fresh deploy unable to
//                 start, and a reader who assumes the absent case is the bug will "fix" it
//                 into exactly that.
//   same          the key is the one this deployment enrolled with.
//   different     hold a refusal naming the cause and the ways back: /ready fails so the deploy
//                 rolls back, and every admin sign-in answers with the same sentence. The process
//                 keeps serving buyers and sellers, who have nothing to do with this key.
//
// The fingerprint is an HMAC of a fixed label under the key, not a hash of the key itself: it
// cannot be reversed into the key, and it changes with every bit of it.
export const ADMIN_MFA_KEY_MISMATCH = "ADMIN_MFA_KEY_MISMATCH";

export const sealingKeyMismatchMessage = (source: string): string =>
  `${source} does not match the key this deployment enrolled its admin second factor with. ` +
  `Every sealed authenticator seed is unreadable under it, so no admin can sign in. ` +
  `Restore the previous value, or - if the change is deliberate - set ADMIN_TOTP_KEY_ROTATED=accept ` +
  `for one boot and have each admin re-enrol, or reset each admin's second factor with ` +
  `scripts/reset-admin-2fa.mjs. Recovery codes are hashed rather than sealed, so an admin who still ` +
  `holds one can sign in and re-enrol without the script.`;

type KeyRow = { fingerprint: string } | null;

/**
 * The check, as a function of the row so a case can drive every answer without a database.
 * `read` returns the fingerprint row (or null), `fingerprint` returns this process's.
 */
export const sealingKeyRefusal = (input: {
  stored: KeyRow;
  fingerprint: string;
  source: string;
}): string | null => {
  if (!input.stored) return null;
  if (input.stored.fingerprint === input.fingerprint) return null;
  return sealingKeyMismatchMessage(input.source);
};

/** The refusal this process is holding, or null. Read by /ready and by the admin sign-in. */
let deploymentKeyRefusal: string | null = null;

export const adminMfaKeyRefusal = (): string | null => deploymentKeyRefusal;

/**
 * Boot: does the key this process resolved match the one the deployment enrolled with?
 *
 * It does NOT stop the process. auth-service serves buyers and sellers too, and exiting takes
 * the whole product down for a condition that affects admins only - a guard that is worse than
 * the failure it guards against. Instead it holds the refusal, which does three things:
 *
 *   /ready answers 503 with the deployment check down, so the deploy's own smoke test fails and
 *   rolls the release back rather than serving with a broken admin sign-in;
 *   every admin sign-in is refused with the runbook's sentence, naming the cause;
 *   the sentence is logged once, at boot, where an operator reading a deploy log sees it.
 *
 * `ADMIN_TOTP_KEY_ROTATED=accept` is the deliberate rotation: it accepts the new key, records
 * its fingerprint over the old one, and says that every enrolment has to be redone - a planned
 * re-enrolment instead of a mass lockout. Nothing else clears the refusal.
 */
export const checkSealingKeyAtBoot = async (): Promise<string | null> => {
  const fingerprint = adminTotpKeyFingerprint();
  const source = adminTotpKeySource();
  const stored = await prisma.admin_mfa_key.findFirst({ select: { fingerprint: true } });

  if (!stored) {
    // The state every new deployment is in, and NOT a mismatch: nothing is enrolled to compare
    // against. The fingerprint is written here so the next boot has one.
    try {
      await prisma.admin_mfa_key.create({ data: { fingerprint } });
      console.log(`[auth-service] admin second factor: sealed the ${source} fingerprint (first boot)`);
    } catch (error) {
      console.error(
        `[auth-service] admin second factor: could not seal the key fingerprint: ${(error as Error)?.message ?? error}`,
      );
    }
    return null;
  }

  if (stored.fingerprint === fingerprint) return null;

  const refusal = sealingKeyMismatchMessage(source);
  if (process.env.ADMIN_TOTP_KEY_ROTATED === "accept") {
    const { count } = await prisma.admin_mfa_key.updateMany({
      where: { fingerprint: stored.fingerprint },
      data: { fingerprint },
    });
    if (count === 0) {
      // A zero match means the row moved between the read that produced this refusal and the write
      // meant to clear it: another boot accepted the same rotation first, or something else wrote
      // the row. This process did not clear the refusal, so it does not report that it did - it
      // holds the refusal, and the next boot re-checks against the row as it now stands. A guard
      // that cannot do its job must not report success.
      console.error(
        `[auth-service] admin second factor: ${source} changed and ADMIN_TOTP_KEY_ROTATED=accept was set, but the stored row no longer carried the old fingerprint, so this process did not clear the refusal. Another boot accepted the rotation first, or the row was written by something else; the next boot re-checks against the row as it stands.`,
      );
      deploymentKeyRefusal = refusal;
      console.error(`[auth-service] FATAL admin second factor: ${refusal}`);
      return refusal;
    }
    console.error(
      `[auth-service] admin second factor: ${source} changed and ADMIN_TOTP_KEY_ROTATED=accept was set, so the new key was accepted. Every admin enrolment is now unreadable and each admin must re-enrol (scripts/reset-admin-2fa.mjs --email ... --yes if they cannot).`,
    );
    return null;
  }

  deploymentKeyRefusal = refusal;
  console.error(`[auth-service] FATAL admin second factor: ${refusal}`);
  return refusal;
};

/**
 * Written at the first boot (checkSealingKeyAtBoot, when no row exists yet) and again at every
 * enrolment: a create that the unique index refuses once a row exists. A refusal is then read back and compared, so a second enrolment
 * under a different key cannot quietly add a second row - it fails the comparison here, at the
 * moment a person is looking at the screen, rather than at the next boot.
 *
 * A failure to write is logged and does not fail the enrolment: the operator has just proved a
 * working code, and the consequence of a missing fingerprint is only that the next boot has
 * nothing to compare - which is the state this check exists to improve, not a worse one.
 */
export const recordSealingKeyFingerprint = async (): Promise<void> => {
  const fingerprint = adminTotpKeyFingerprint();
  try {
    const existing = await prisma.admin_mfa_key.findFirst({ select: { fingerprint: true } });
    if (existing) {
      const refusal = sealingKeyRefusal({ stored: existing, fingerprint, source: adminTotpKeySource() });
      if (refusal) throw new Error(refusal);
      return;
    }
    await prisma.admin_mfa_key.create({ data: { fingerprint } });
  } catch (error) {
    const message = (error as Error)?.message ?? String(error);
    // A concurrent enrolment can win the create; the row it wrote is the one that counts, and
    // the comparison above is what decides whether this process agrees with it.
    if (/unique|E11000|P2002/i.test(message)) {
      const existing = await prisma.admin_mfa_key.findFirst({ select: { fingerprint: true } });
      const refusal = sealingKeyRefusal({ stored: existing, fingerprint, source: adminTotpKeySource() });
      // The caught error is the duplicate-key evidence: it is why this branch ran at all, and a
      // refusal that drops it leaves whoever reads the log with the reason removed.
      if (refusal) throw new Error(refusal, { cause: error });
      return;
    }
    console.error(`[auth-service] could not record the admin second factor's key fingerprint: ${message}`);
  }
};
