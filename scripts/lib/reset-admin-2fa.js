// The break-glass reset for one admin's second factor, as the testable half.
//
// scripts/reset-admin-2fa.mjs is the shell around this - Prisma and a terminal. What lives
// here is the part a case can drive without a database: the arguments, the refusals, and
// the audit row the shell writes.
//
// Why it exists (docs/security/admin-2fa.md): there is no route that turns the factor off,
// and no switch that turns it off for everyone. An operator who loses both the
// authenticator and the recovery codes has one way back - a person with shell access on the
// server clears that one account's factor, and the next sign-in is a forced enrolment. The
// script is therefore the highest-value target in the system, so it:
//
//   - is not imported by any app, and no route can reach it (a case fails if one starts to);
//   - refuses to act without an explicit --yes;
//   - prints the account's email and id before it touches anything, so the person running
//     it can see which account they are about to open;
//   - writes an audit row whether it succeeds or fails, naming the account and the operator.

export const USAGE = `Reset one admin account's second factor.

  node scripts/reset-admin-2fa.mjs --email <address> --yes

What it does: clears that account's authenticator seed, any unconfirmed enrolment and its
recovery codes, and bumps its session generation so every session it had ends. The next
sign-in is a forced enrolment, exactly as a brand-new admin's is.

  --email <address>   the admin account to reset (required)
  --yes               confirm the reset. Without it the script prints the account it would
                      reset and exits without writing anything.
  --help              this text

There is no --all and no wildcard: one account per run, named. If the address matches no
account, or more than one, the script writes an audit row saying so and exits non-zero.`;

/**
 * The arguments, or the reason they are refused. Nothing here is echoed back: an address
 * is a thing a person typed, and an unknown flag is reported without its value.
 */
export const parseResetArgs = (argv) => {
  const args = { email: null, yes: false, help: false };
  const errors = [];
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--help" || flag === "-h") {
      args.help = true;
      continue;
    }
    if (flag === "--yes") {
      args.yes = true;
      continue;
    }
    if (flag === "--email") {
      const value = argv[i + 1];
      i += 1;
      if (!value || value.startsWith("--")) {
        errors.push("--email needs an address after it");
        continue;
      }
      args.email = value;
      continue;
    }
    errors.push(`unknown argument: ${flag.startsWith("--") ? flag : "a value with no flag"}`);
  }
  return { args, errors };
};

/** Why this run cannot act, or null when it can. */
export const resetRefusal = (args) => {
  if (args.help) return null;
  if (!args.email) return "name the account with --email";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(args.email).trim())) {
    return "--email is not an address";
  }
  if (!args.yes) {
    return "refusing to reset a second factor without --yes";
  }
  return null;
};

export const normaliseEmail = (email) => String(email ?? "").trim().toLowerCase();

/**
 * The audit row this run leaves, in the shape audit_logs holds.
 *
 * `outcome` is one of "reset", "no-account", "ambiguous" or "failed". The account is the
 * target - its id when one was found, its label always - and the operator is whoever ran
 * the script: the account that owns the shell is the only identity this has, and naming it
 * is what makes the row answerable months later. `actorType` is "system" because no admin
 * account did this; a person with shell access did.
 */
export const resetAuditRow = (input) => ({
  actorType: "system",
  actorId: null,
  action: input.outcome === "reset" ? "admin.mfa_reset" : "admin.mfa_reset_failed",
  targetType: "admin",
  targetId: input.accountId ?? null,
  targetLabel: input.email ?? null,
  metadata: {
    outcome: input.outcome,
    operator: input.operator ?? null,
    host: input.host ?? null,
    ...(typeof input.recoveryCodesRetired === "number"
      ? { recoveryCodesRetired: input.recoveryCodesRetired }
      : {}),
    ...(typeof input.hadFactor === "boolean" ? { hadFactor: input.hadFactor } : {}),
  },
  requestId: null,
});
