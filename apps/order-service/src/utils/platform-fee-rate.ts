import prisma from "@packages/libs/prisma";
import { createLogger } from "@packages/libs/logs/structured-logger";
import { PLATFORM_FEE_RATE, isPlatformFeeRate } from "@packages/utils/platform-fee";

const logger = createLogger("order-service");

/**
 * The commission rate in force for a new charge, read from the admin setting.
 *
 * One function, so a per-seller override can slot in here later without the
 * charge learning where the rate came from.
 *
 * `sellerId` is accepted and not read yet, on purpose. The answer on 2026-12-08
 * was one global rate and no per-seller override, so nothing here may branch on
 * it today - but an override that arrives later belongs inside this function,
 * and taking the id now means adding it costs a branch here rather than a
 * signature change at the charge and everywhere else that asks.
 *
 * The fallback is the default rate and never zero, deliberately. A missing row, a
 * field an older deployment never wrote, and a value outside the band all mean
 * "we do not know the rate", and a zero that arrives by absence is free
 * commission on every order until somebody notices. A stored value outside the
 * band is logged rather than used: 10 typed where 0.10 was meant would otherwise
 * take 1000% of every order.
 */
export const currentPlatformFeeRate = async (
  sellerId?: string | null,
): Promise<number> => {
  void sellerId;
  try {
    const config = await prisma.site_config.findFirst({
      select: { platformFeeRate: true },
    });
    const stored = config?.platformFeeRate;
    if (stored === undefined || stored === null) return PLATFORM_FEE_RATE;
    if (isPlatformFeeRate(stored)) return stored;
    logger.error(
      `The stored commission rate is not a rate (${String(stored)}), so the default ${PLATFORM_FEE_RATE} is being charged. Set it again on the admin payments page.`,
    );
    return PLATFORM_FEE_RATE;
  } catch (error: any) {
    // A read that fails is not a fact about the rate. Charging the default keeps
    // the checkout working and is the number the setting started from; refusing
    // the payment would turn a database hiccup into a closed shop.
    logger.error(
      `Could not read the commission rate, so the default ${PLATFORM_FEE_RATE} is being charged: ${error?.message ?? error}`,
    );
    return PLATFORM_FEE_RATE;
  }
};
