// The break-glass reset for one admin's second factor. Read the head of
// scripts/lib/reset-admin-2fa.js first: it explains why this exists, why it is not
// reachable from the app, and what it refuses.
//
//   node scripts/reset-admin-2fa.mjs --email admin@example.com --yes
//
// It writes through Prisma so the row keeps the product's own shape, and it writes its audit
// row before it exits - including on every failure it can still reach the database for. The
// seed is never printed, and nothing here reads one: the fields are cleared, not shown.
import os from "node:os";
import { PrismaClient } from "@prisma/client";
import {
  USAGE,
  normaliseEmail,
  parseResetArgs,
  resetAuditRow,
  resetRefusal,
} from "./lib/reset-admin-2fa.js";

const prisma = new PrismaClient();

const operator = process.env.SUDO_USER || process.env.USER || process.env.LOGNAME || null;
const host = os.hostname();

const writeAudit = async (row) => {
  try {
    await prisma.audit_logs.create({ data: row });
    return true;
  } catch (error) {
    // The reset may already have happened; a failed audit write must be loud, and must not
    // be reported as "nothing changed".
    console.error(`could not write the audit row: ${error?.message ?? error}`);
    return false;
  }
};

const fail = async (message, row) => {
  console.error(message);
  if (row) await writeAudit(resetAuditRow(row));
  process.exit(1);
};

const main = async () => {
  const { args, errors } = parseResetArgs(process.argv.slice(2));
  if (errors.length > 0) {
    console.error(errors.join("\n"));
    console.error("");
    console.error(USAGE);
    process.exit(2);
  }
  if (args.help) {
    console.log(USAGE);
    return;
  }

  const refusal = resetRefusal(args);
  if (refusal) {
    console.error(refusal);
    console.error("");
    console.error(USAGE);
    process.exit(2);
  }

  const address = normaliseEmail(args.email);
  const matches = await prisma.users.findMany({
    where: { OR: [{ emailNormalised: address }, { email: address }] },
    select: { id: true, email: true, role: true, totpEnrolledAt: true },
    take: 2,
  });

  if (matches.length === 0) {
    await fail(`no account holds ${address}; nothing was changed`, {
      outcome: "no-account",
      email: address,
      operator,
      host,
    });
  }
  if (matches.length > 1) {
    await fail(
      `${matches.length} accounts hold ${address}; this script resets one named account, so nothing was changed`,
      { outcome: "ambiguous", email: address, operator, host },
    );
  }

  const account = matches[0];
  if (account.role !== "admin") {
    await fail(`${address} is not an admin account; nothing was changed`, {
      outcome: "no-account",
      email: address,
      accountId: account.id,
      operator,
      host,
    });
  }

  // Printed before anything is written: the person running this reads which account it is
  // about to open. The address is the one the row holds, not the one that was typed.
  console.log(`account: ${account.email} (id ${account.id})`);
  console.log(`authenticator set: ${account.totpEnrolledAt ? "yes" : "no"}`);

  try {
    // Retired, not deleted: a used code and a code that was cleared are the same thing at
    // the next sign-in, and the rows are the record of what was issued. Nothing in this
    // script removes a row, which is also what keeps it outside the "a script that empties a
    // database must prove it is a test database" rule - this one is meant to run on the real
    // one.
    const retired = await prisma.admin_recovery_codes.updateMany({
      where: { userId: account.id, usedAt: null },
      data: { usedAt: new Date() },
    });
    await prisma.users.update({
      where: { id: account.id },
      data: {
        totpSecretSealed: null,
        totpEnrolledAt: null,
        totpPendingSealed: null,
        totpPendingAt: null,
        // Every session this account had ends with the factor it proved: a reset is how a
        // lost device is handled, so a session on the lost device must not outlive it.
        tokenVersion: { increment: 1 },
      },
    });
    await writeAudit(
      resetAuditRow({
        outcome: "reset",
        email: account.email,
        accountId: account.id,
        operator,
        host,
        recoveryCodesRetired: retired.count,
        hadFactor: Boolean(account.totpEnrolledAt),
      }),
    );
    console.log("second factor cleared; the next sign-in must set one up");
  } catch (error) {
    await fail(`the reset did not complete: ${error?.message ?? error}`, {
      outcome: "failed",
      email: account.email,
      accountId: account.id,
      operator,
      host,
    });
  }
};

main()
  .catch(async (error) => {
    console.error(`the reset did not run: ${error?.message ?? error}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect().catch(() => {});
  });
