import { NextFunction, Request, Response } from "express";
import prisma from "@packages/libs/prisma";
import {
  PLATFORM_WITHDRAWAL_MINIMUM_MINOR,
  WITHDRAWAL_MINIMUM_MAX_MINOR,
  isWithdrawalMinimumMinor,
} from "@packages/utils/withdrawal-minimum";
import { auditAdminAction } from "../../utils/admin-audit";

/**
 * The smallest withdrawal a seller may ask for, read and written by the admin dashboard.
 *
 * **Three states, and the screen has to be able to tell them apart** - that is the whole reason
 * this is not a copy of the commission rate's controller beside it:
 *
 * - `stored: false` - nobody has set one. The platform default of 100 EGP is in force.
 * - `stored: true, minimumMinor: 0` - an admin decided there is no floor, and a request for one
 *   piastre is the seller's to make.
 * - `stored: true, minimumMinor: n` - a figure somebody chose.
 *
 * A body that reported only the number would render the first and the second as an empty box and a
 * zero, and an admin who set zero deliberately could not tell whether their decision had been saved
 * or whether the default was about to be applied over it.
 */
const minimumBody = (input: {
  minimumMinor: number;
  stored: boolean;
  invalidStoredMinimum?: number | null;
}) => ({
  success: true,
  minimumMinor: input.minimumMinor,
  stored: input.stored,
  // The two states a screen renders differently, named rather than inferred from a number.
  neverSet: !input.stored,
  noMinimum: input.stored && input.minimumMinor === 0,
  invalidStoredMinimum: input.invalidStoredMinimum ?? null,
  defaultMinimumMinor: PLATFORM_WITHDRAWAL_MINIMUM_MINOR,
  maxMinimumMinor: WITHDRAWAL_MINIMUM_MAX_MINOR,
});

const invalidStoredOf = (stored: unknown): number | null =>
  typeof stored === "number" && Number.isFinite(stored) && !isWithdrawalMinimumMinor(stored)
    ? stored
    : null;

export const getWithdrawalMinimum = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const config = await prisma.site_config.findFirst({
      select: { withdrawalMinimumMinor: true },
    });
    const stored = config?.withdrawalMinimumMinor;
    if (stored === undefined || stored === null) {
      return res.status(200).json(
        minimumBody({ minimumMinor: PLATFORM_WITHDRAWAL_MINIMUM_MINOR, stored: false }),
      );
    }
    if (isWithdrawalMinimumMinor(stored)) {
      return res.status(200).json(minimumBody({ minimumMinor: stored, stored: true }));
    }
    // A stored value outside the band is not a decision. The screen says which number it found,
    // so an admin can see that 25000000 was typed where 250000 was meant.
    return res.status(200).json(
      minimumBody({
        minimumMinor: PLATFORM_WITHDRAWAL_MINIMUM_MINOR,
        stored: false,
        invalidStoredMinimum: invalidStoredOf(stored),
      }),
    );
  } catch (error) {
    return next(error);
  }
};

export const updateWithdrawalMinimum = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const raw = (req.body ?? {}).minimumMinor;
    // A form posts a string; an empty string is not zero, it is "nothing typed". Zero has to be
    // typed as zero, because it is the one value that means a decision rather than an absence.
    if (typeof raw === "string" && raw.trim() === "") {
      return res.status(400).json({
        success: false,
        message: `Type a minimum in piastres, or type 0 if the platform should have none. An empty box is neither.`,
      });
    }
    const minimumMinor = typeof raw === "string" ? Number(raw) : raw;

    if (!isWithdrawalMinimumMinor(minimumMinor)) {
      return res.status(400).json({
        success: false,
        message: `The withdrawal minimum has to be a whole number of piastres from 0 to ${WITHDRAWAL_MINIMUM_MAX_MINOR}. Type 0 for no minimum.`,
      });
    }

    const config = await prisma.site_config.findFirst({
      select: { id: true, withdrawalMinimumMinor: true },
    });
    const before = isWithdrawalMinimumMinor(config?.withdrawalMinimumMinor)
      ? config!.withdrawalMinimumMinor
      : null;

    if (config) {
      await prisma.site_config.update({
        where: { id: config.id },
        data: { withdrawalMinimumMinor: minimumMinor },
      });
    } else {
      // The row is created at boot by initializeSiteConfig; a database that has none yet still
      // has to be settable rather than answering 500.
      await prisma.site_config.create({
        data: { categories: [], subCategories: {}, withdrawalMinimumMinor: minimumMinor },
      });
    }

    await auditAdminAction(req, "settings.withdrawal_minimum", {
      type: "settings",
      id: config?.id ?? "site_config",
      label: "withdrawal minimum",
    }, { minimumFrom: before, minimumTo: minimumMinor });

    return res.status(200).json(minimumBody({ minimumMinor, stored: true }));
  } catch (error) {
    return next(error);
  }
};
