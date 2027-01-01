import prisma from "@packages/libs/prisma";
import { createLogger } from "@packages/libs/logs/structured-logger";
import { withdrawalsSwitchStateOf } from "@packages/utils/withdrawals-switch";

const logger = createLogger("order-service");

// The last thing this process said about a switch it could not read, so a bad row or a failing read
// is reported once rather than on every wallet load - and reported again if it changes, or after a
// read that worked. A warning per read is a warning nobody can read.
let warnedAbout: string | null = null;

/**
 * Whether sellers can ask for their money, read from the admin setting now.
 *
 * The value is `site_config.withdrawalsOpen`, the same row the admin dashboard writes and the same
 * one the commission rate and the withdrawal minimum live in. It is read on every decision rather
 * than cached: a flip has to reach the next request on every server process, and a cache - even a
 * short one - is the process's memory again, which is the thing this replaced.
 *
 * **Every answer that is not a stored `true` is closed**, and the four of them are distinct where a
 * person reads them:
 *
 * - `never-set` (no row, or the field null): closed. A fresh deploy has not decided to open
 *   withdrawals, and the door that lets money leave a seller's balance is not the one to inherit open.
 * - `false`: closed, because an admin closed it.
 * - `unreadable` (anything else in the column): closed, and logged with the value, because a value
 *   somebody stored is somebody trying to decide and a typo must withhold money rather than pay it out.
 * - a read that fails: closed, and logged. This is the one place this module departs from the
 *   withdrawal minimum beside it, which answers the platform default when the read fails so an
 *   outage does not stop every request. A default that opens the door is the wrong way to be wrong
 *   during an outage: refusing every request is a seller reading "withdrawals aren't open" and
 *   trying again later, while opening them is money leaving on the strength of a read that did not
 *   happen.
 */
export const currentWithdrawalsOpen = async (): Promise<boolean> => {
  let stored: unknown;
  try {
    const config = await prisma.site_config.findFirst({
      select: { withdrawalsOpen: true },
    });
    stored = config?.withdrawalsOpen;
  } catch (error: any) {
    const said = `read-failed:${error?.message ?? String(error)}`;
    if (warnedAbout !== said) {
      warnedAbout = said;
      logger.error(
        `Could not read the withdrawals switch, so withdrawals are closed until a read succeeds: ${error?.message ?? error}`,
      );
    }
    return false;
  }

  const state = withdrawalsSwitchStateOf(stored);
  if (state === "unreadable") {
    const said = `unreadable:${typeof stored}:${String(stored)}`;
    if (warnedAbout !== said) {
      warnedAbout = said;
      logger.error(
        `The stored withdrawals switch is not a value this platform can read (${typeof stored} ${String(stored)}), so withdrawals are closed. Open or close them again on the admin dashboard.`,
      );
    }
    return false;
  }

  // A readable answer is the all-clear: whatever was complained about before has been fixed, and a
  // later breakage is a new warning rather than one this process has already spent.
  warnedAbout = null;
  return state === "open";
};
