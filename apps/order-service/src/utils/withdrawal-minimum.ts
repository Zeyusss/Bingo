import prisma from "@packages/libs/prisma";
import { createLogger } from "@packages/libs/logs/structured-logger";
import {
  PLATFORM_WITHDRAWAL_MINIMUM_MINOR,
  isWithdrawalMinimumMinor,
} from "@packages/utils/withdrawal-minimum";

const logger = createLogger("order-service");

/**
 * The smallest withdrawal in force, read from the admin setting.
 *
 * Three answers, and the difference between the first two is the whole point of the field:
 *
 * - **nobody has set one** (no row, or the field absent/null): the platform default, 100 EGP, and
 *   `configured: false` so the refusal can say the figure is the platform's own;
 * - **an admin set zero**: no minimum at all, `configured: true`, and no refusal fires - zero is a
 *   decision here, not an absence, which is exactly where this departs from the commission rate;
 * - **the stored value is not a usable number** (negative, fractional, above the band): the default,
 *   logged, because a bad row is not a decision and reading it as "no minimum" moves money by hand
 *   for a figure nobody meant.
 *
 * A read that fails answers the default for the same reason the fee rate does: refusing every
 * withdrawal because a database hiccuped would close the seller's money behind an outage. The
 * default is the floor that existed before the setting did.
 */
export const currentWithdrawalMinimum = async (): Promise<{
  minimumMinor: number;
  configured: boolean;
}> => {
  try {
    const config = await prisma.site_config.findFirst({
      select: { withdrawalMinimumMinor: true },
    });
    const stored = config?.withdrawalMinimumMinor;
    if (stored === undefined || stored === null) {
      return { minimumMinor: PLATFORM_WITHDRAWAL_MINIMUM_MINOR, configured: false };
    }
    if (isWithdrawalMinimumMinor(stored)) {
      return { minimumMinor: stored, configured: true };
    }
    logger.error(
      `The stored withdrawal minimum is not a minimum (${String(stored)}), so the platform default ${PLATFORM_WITHDRAWAL_MINIMUM_MINOR} is being applied. Set it again on the admin payments page.`,
    );
    return { minimumMinor: PLATFORM_WITHDRAWAL_MINIMUM_MINOR, configured: false };
  } catch (error: any) {
    logger.error(
      `Could not read the withdrawal minimum, so the platform default ${PLATFORM_WITHDRAWAL_MINIMUM_MINOR} is being applied: ${error?.message ?? error}`,
    );
    return { minimumMinor: PLATFORM_WITHDRAWAL_MINIMUM_MINOR, configured: false };
  }
};
