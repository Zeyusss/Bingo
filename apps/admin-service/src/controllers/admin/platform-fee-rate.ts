import { NextFunction, Request, Response } from "express";
import prisma from "@packages/libs/prisma";
import {
  PLATFORM_FEE_RATE,
  PLATFORM_FEE_RATE_MAX,
  PLATFORM_FEE_RATE_MIN,
  isPlatformFeeRate,
} from "@packages/utils/platform-fee";
import { auditAdminAction } from "../../utils/admin-audit";

/**
 * The platform's commission rate, read and written by the admin dashboard.
 *
 * Changing it is a money action, so the write carries the same guards as every
 * other admin write, refuses anything outside the band, and leaves an audit row
 * with the rate before and after. The rate only affects charges made after it:
 * each order keeps the fee it was charged (`orders.platformFeeMinor`), so a
 * change never rewrites a paid order.
 */
// `invalidStoredRate` is the number in the row when it is one this platform will
// not charge. Without it the screen cannot tell "nobody has set this" from
// "somebody stored 10 where 0.10 was meant", and it says the first while the row
// holds the second.
const rateBody = (
  rate: number,
  stored: boolean,
  invalidStoredRate: number | null = null,
) => ({
  success: true,
  rate,
  stored,
  invalidStoredRate,
  defaultRate: PLATFORM_FEE_RATE,
  minRate: PLATFORM_FEE_RATE_MIN,
  maxRate: PLATFORM_FEE_RATE_MAX,
});

const invalidStoredOf = (stored: unknown): number | null =>
  typeof stored === "number" && Number.isFinite(stored) && !isPlatformFeeRate(stored)
    ? stored
    : null;

export const getPlatformFeeRate = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const config = await prisma.site_config.findFirst({
      select: { platformFeeRate: true },
    });
    const stored = config?.platformFeeRate;
    const inForce = isPlatformFeeRate(stored) ? stored : PLATFORM_FEE_RATE;
    // `stored` is what lets the screen say "this is the default, nobody has set
    // it" rather than showing 10% as if an admin had chosen it.
    return res.status(200).json(
      rateBody(inForce, isPlatformFeeRate(stored), invalidStoredOf(stored)),
    );
  } catch (error) {
    return next(error);
  }
};

export const updatePlatformFeeRate = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const raw = (req.body ?? {}).rate;
    // A form posts a string; an empty string is not zero, it is "nothing typed".
    const rate =
      typeof raw === "string" && raw.trim() !== "" ? Number(raw) : raw;

    if (!isPlatformFeeRate(rate)) {
      return res.status(400).json({
        success: false,
        message: `The commission rate has to be a number between ${PLATFORM_FEE_RATE_MIN * 100}% and ${PLATFORM_FEE_RATE_MAX * 100}%.`,
      });
    }

    const config = await prisma.site_config.findFirst({
      select: { id: true, platformFeeRate: true },
    });
    const before = isPlatformFeeRate(config?.platformFeeRate)
      ? config!.platformFeeRate
      : PLATFORM_FEE_RATE;

    if (config) {
      await prisma.site_config.update({
        where: { id: config.id },
        data: { platformFeeRate: rate },
      });
    } else {
      // The row is created at boot by initializeSiteConfig; a database that has
      // none yet still has to be settable rather than answering 500.
      await prisma.site_config.create({
        data: { categories: [], subCategories: {}, platformFeeRate: rate },
      });
    }

    await auditAdminAction(req, "settings.platform_fee_rate", {
      type: "settings",
      id: config?.id ?? "site_config",
      label: "commission rate",
    }, { rateFrom: before, rateTo: rate });

    return res.status(200).json(rateBody(rate, true));
  } catch (error) {
    return next(error);
  }
};
