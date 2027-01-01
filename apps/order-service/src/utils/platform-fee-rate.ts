import prisma from "@packages/libs/prisma";
import { createLogger } from "@packages/libs/logs/structured-logger";
import { PLATFORM_FEE_RATE, isPlatformFeeRate } from "@packages/utils/platform-fee";

const logger = createLogger("order-service");

/**
 * What the stored commission rate says, with "we do not know" as its own answer.
 *
 * Two callers ask this question and they cannot answer it the same way. The charge cannot stop:
 * a buyer at the checkout must not be refused because a settings read failed, so it takes the
 * default and keeps selling - that is `currentPlatformFeeRate` below, and the default is never
 * zero, because a zero that arrives by absence is free commission on every order until somebody
 * notices. A writer that is about to move money between the platform and a seller cannot do that:
 * a correction computed against a guessed rate is a real debit or credit for a difference nobody
 * decided, keyed under a rate version that is not the rate. So the fact comes back as a fact, and
 * each caller decides what an unknown means to it.
 *
 * Out of band and unreadable are separate answers because they are separate facts. A stored value
 * outside the band is a setting somebody has to fix and stays wrong until they do; a read that
 * threw is a database that was briefly unavailable and is usually right on the next pass. Both
 * are logged here, once, where the value and the error are in hand.
 */
export type PlatformFeeRateRead =
  | { rate: number }
  | { unknown: "out-of-band"; stored: unknown }
  | { unknown: "unreadable" };

/**
 * The commission rate in force, read from the admin setting.
 *
 * One function, so a per-seller override can slot in here later without the charge learning where
 * the rate came from.
 *
 * `sellerId` is accepted and not read yet, on purpose. The answer on 2026-12-08 was one global
 * rate and no per-seller override, so nothing here may branch on it today - but an override that
 * arrives later belongs inside this function, and taking the id now means adding it costs a branch
 * here rather than a signature change at the charge and everywhere else that asks.
 *
 * A missing row or a field an older deployment never wrote is not an unknown: it is a database
 * that has never been told a rate, and the default is the number the setting started from.
 */
export const readPlatformFeeRate = async (
  sellerId?: string | null,
): Promise<PlatformFeeRateRead> => {
  void sellerId;
  try {
    const config = await prisma.site_config.findFirst({
      select: { platformFeeRate: true },
    });
    const stored = config?.platformFeeRate;
    if (stored === undefined || stored === null) return { rate: PLATFORM_FEE_RATE };
    if (isPlatformFeeRate(stored)) return { rate: stored };
    // A stored value outside the band is logged rather than used: 10 typed where 0.10 was meant
    // would otherwise take 1000% of every order.
    logger.error(
      `The stored commission rate is not a rate (${String(stored)}), so the default ${PLATFORM_FEE_RATE} is being charged. Set it again on the admin payments page.`,
    );
    return { unknown: "out-of-band", stored };
  } catch (error: any) {
    // A read that fails is not a fact about the rate. Charging the default keeps the checkout
    // working and is the number the setting started from; refusing the payment would turn a
    // database hiccup into a closed shop.
    logger.error(
      `Could not read the commission rate, so the default ${PLATFORM_FEE_RATE} is being charged: ${error?.message ?? error}`,
    );
    return { unknown: "unreadable" };
  }
};

/**
 * The commission rate to charge, with the default standing in for an unknown one.
 *
 * For the charge, and only for the charge. A writer that moves money between the platform and a
 * seller reads `readPlatformFeeRate` instead and treats an unknown as "not now": see the note on
 * that function.
 */
export const currentPlatformFeeRate = async (
  sellerId?: string | null,
): Promise<number> => {
  const read = await readPlatformFeeRate(sellerId);
  return "rate" in read ? read.rate : PLATFORM_FEE_RATE;
};
