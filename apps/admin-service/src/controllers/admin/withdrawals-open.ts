import { NextFunction, Request, Response } from "express";
import prisma from "@packages/libs/prisma";
import { writeAuditLog } from "@packages/libs/audit/audit-log";
import { createLogger } from "@packages/libs/logs/structured-logger";
import {
  WithdrawalsSwitchState,
  withdrawalsSwitchStateOf,
} from "@packages/utils/withdrawals-switch";
import { adminAuditEntry, sendAdminAuditCopy } from "../../utils/admin-audit";

const logger = createLogger("admin-service");

/**
 * Whether sellers can ask for their money, read and written by the admin dashboard.
 *
 * **This replaced an environment variable**, and the three reasons are the three things the variable
 * could not do:
 *
 * - it lived in one process's memory, so a flip meant a redeploy and a restart of every instance;
 * - it left no record of who flipped it, or when;
 * - a deploy that never set it took a default nobody had chosen.
 *
 * The value is `site_config.withdrawalsOpen`, the row the commission rate and the withdrawal minimum
 * are stored in. It is read by `currentWithdrawalsOpen()` in the order service at the moment of each
 * decision, so a flip reaches the next request on every server process without a restart.
 *
 * **Four states, and the screen has to be able to tell them apart** - which is why the body names the
 * state rather than answering a boolean:
 *
 * - `never-set` - nobody has opened withdrawals since the setting existed. Closed, and it is not the
 *   same sentence as "somebody closed them": this one is a decision waiting to be made.
 * - `closed` - an admin closed it.
 * - `open` - an admin opened it.
 * - `unreadable` - the column holds something that is not a boolean (a hand edit that wrote the word
 *   "true", a 1, a value a migration left behind). Closed, and the value is named so an operator can
 *   see what they are correcting instead of being told nobody has set this.
 *
 * Every flip writes an audit row into the existing admin trail, with the actor and the time on it,
 * which the audit-log page already reads. A second trail for this one setting would be a second thing
 * to remember to look at. The row is written in the same transaction as the setting, with the insert
 * set to throw: a trail insert that failed after the setting had moved would be a door opened with
 * nobody's name on it, so a failure here rolls the flip back and answers 503 rather than reporting
 * itself to stderr while the switch stays moved.
 */

const AUDIT_ACTION = "settings.withdrawals_open";

type LastFlip = { actorId: string | null; actorName: string | null; at: string; openTo: boolean };

const lastFlipOf = async (): Promise<LastFlip | null> => {
  const row = await prisma.audit_logs.findFirst({
    where: { action: AUDIT_ACTION },
    orderBy: { createdAt: "desc" },
    select: { actorId: true, createdAt: true, metadata: true },
  });
  if (!row) return null;
  // The name is read here rather than stored on the audit row: the trail keeps ids and fixed words
  // only, and a name that changes should read as it is now on a screen that is only explaining who
  // the id belongs to.
  let actorName: string | null = null;
  if (row.actorId) {
    const actor = await prisma.users.findUnique({
      where: { id: row.actorId },
      select: { name: true },
    });
    actorName = actor?.name ?? null;
  }
  const metadata: any = row.metadata ?? {};
  return {
    actorId: row.actorId ?? null,
    actorName,
    at: row.createdAt.toISOString(),
    openTo: metadata.openTo === true,
  };
};

const switchBody = async (stored: unknown, extra: Record<string, any> = {}) => {
  const state: WithdrawalsSwitchState = withdrawalsSwitchStateOf(stored);
  return {
    success: true,
    // The answer the order service would give, from the same function, so a screen and a request
    // cannot disagree about the door.
    open: state === "open",
    state,
    // The value the column holds when it is one this platform cannot read. Null in every other
    // state: there is nothing to show, and a number here would read as a setting.
    storedValue: state === "unreadable" ? String(stored) : null,
    lastFlip: await lastFlipOf(),
    ...extra,
  };
};

export const getWithdrawalsOpen = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const config = await prisma.site_config.findFirst({
      select: { withdrawalsOpen: true },
    });
    return res.status(200).json(await switchBody(config?.withdrawalsOpen));
  } catch (error) {
    return next(error);
  }
};

export const updateWithdrawalsOpen = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const raw = (req.body ?? {}).open;
    // A form posts strings; a boolean is what the API documents. Anything else - including an empty
    // string and the word "yes" - is refused rather than guessed at: this is the one setting whose
    // misreading pays money out, and the old variable's four spellings are exactly what this
    // replaces.
    const open =
      raw === true || raw === "true"
        ? true
        : raw === false || raw === "false"
          ? false
          : null;
    if (open === null) {
      return res.status(400).json({
        success: false,
        message: "Send true to open withdrawals or false to close them.",
      });
    }

    const config = await prisma.site_config.findFirst({
      select: { id: true, withdrawalsOpen: true },
    });
    const before = config?.withdrawalsOpen;

    // A press that changes nothing is not a flip, and the trail records flips. The stored value is
    // compared rather than the state: repairing an unreadable column to the same boolean the screen
    // would have shown is a change, and it is the one an operator most needs a row for.
    if (before === open) {
      return res.status(200).json(
        await switchBody(before, {
          unchanged: true,
          message: open
            ? "Withdrawals were already open. Nothing changed and nothing was recorded."
            : "Withdrawals were already closed. Nothing changed and nothing was recorded.",
        }),
      );
    }

    const target = {
      type: "settings" as const,
      id: config?.id ?? "site_config",
      label: "withdrawals open",
    };
    // Who and when are the audit row's own columns; these are what it changed. `wasSet` is what
    // separates "closed" from "never set" in the row, because a null `openFrom` is dropped by the
    // metadata filter and would leave the two looking alike.
    const metadata = {
      openFrom: before === true,
      wasSet: before === true || before === false,
      openTo: open,
    };

    // THE CHANGE AND ITS RECORD ARE ONE WRITE. This is the setting that decides whether every
    // seller's money can leave, and the row that says who moved it is the only thing that makes a
    // flip attributable to a person - so a trail insert that failed after the setting had moved
    // would be a door opened with nobody's name on it, which is the defect the audit trail exists
    // to prevent. Both go in one transaction and the audit insert is `throwOnFailure`, the same
    // shape the reconciliation closes use: if the row cannot be written, the setting does not
    // move, the admin is answered 503 - not a 500, because nothing failed unexpectedly: the write was
    // refused and the door is exactly where it was - and the door is where it was.
    try {
      await prisma.$transaction(async (tx) => {
        if (config) {
          await tx.site_config.update({
            where: { id: config.id },
            data: { withdrawalsOpen: open },
          });
        } else {
          // The row is created at boot by initializeSiteConfig; a database that has none yet still
          // has to be settable rather than answering 500.
          await tx.site_config.create({
            data: { categories: [], subCategories: {}, withdrawalsOpen: open },
          });
        }
        await writeAuditLog(adminAuditEntry(req, AUDIT_ACTION, target, metadata), tx, {
          throwOnFailure: true,
        });
      });
    } catch (error: any) {
      // Loud, and naming what did not happen: a generic 500 here would leave the operator
      // guessing whether the switch moved. It did not - the transaction carried both writes.
      logger.error(
        `The withdrawals switch was not changed: the audit row could not be written, so the settings write was rolled back (${error?.message ?? error}).`,
      );
      return res.status(503).json({
        success: false,
        message:
          "The switch was not changed: the record of who changed it could not be written, so nothing was saved. Try again.",
      });
    }

    // The log stream's copy, after the commit rather than inside it: a copy sent from inside a
    // transaction that then aborted would announce a flip the record does not have.
    await sendAdminAuditCopy(req, AUDIT_ACTION, target, metadata);

    return res.status(200).json(await switchBody(open, { unchanged: false }));
  } catch (error) {
    return next(error);
  }
};
