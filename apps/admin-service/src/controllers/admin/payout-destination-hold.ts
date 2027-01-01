import { NextFunction, Request, Response } from "express";
import prisma from "@packages/libs/prisma";
import {
  PAYOUT_DESTINATION_HOLD_BOUNDS,
  PAYOUT_DESTINATION_HOLD_DAYS,
  destinationHoldDaysOf,
  destinationHoldDaysFromStored,
} from "@packages/utils/seller-payout-destinations";
import { auditAdminAction } from "../../utils/admin-audit";

/**
 * How long a new payout destination waits before it can be paid, read and written by the dashboard.
 *
 * The hold is the defence against an account takeover that points the payout at another wallet: the
 * money must not move before the seller notices. It landed as a column with a default and no door -
 * nothing could change it - so this controller is the door. The number belongs to the operator for
 * the same reason the commission rate and the withdrawal minimum do: it is a rule about this
 * marketplace's money, and the only person who owns that rule is the one who owns the marketplace.
 *
 * **Three states, and the screen has to tell them apart**, the same three the withdrawal minimum
 * carries: nobody has set one and the starting value of five days is in force; somebody set a
 * figure; or the column holds a number the band refuses, in which case the screen names it rather
 * than showing a figure nobody chose. The band is 1 to 30 days - a typo must not hold a shop for a
 * year, and zero is not a shorter hold, it is the absence of the defence this exists for.
 */
const holdBody = (input: {
  holdDays: number;
  stored: boolean;
  invalidStoredHold?: number | null;
}) => ({
  success: true,
  holdDays: input.holdDays,
  stored: input.stored,
  neverSet: !input.stored,
  invalidStoredHold: input.invalidStoredHold ?? null,
  defaultHoldDays: PAYOUT_DESTINATION_HOLD_DAYS,
  minHoldDays: PAYOUT_DESTINATION_HOLD_BOUNDS.min,
  maxHoldDays: PAYOUT_DESTINATION_HOLD_BOUNDS.max,
});

const invalidStoredOf = (stored: unknown): number | null =>
  typeof stored === "number" && Number.isFinite(stored) && destinationHoldDaysOf(stored) !== stored
    ? stored
    : null;

export const getPayoutDestinationHold = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const config = await prisma.site_config.findFirst({
      // Both units, because the rename is a drop plus a create in Mongo: a document written before
      // it keeps its hours and has no days, and reading only the new field would answer "nobody has
      // set this" over a number somebody did set.
      select: { id: true, payoutDestinationHoldDays: true, payoutDestinationHoldHours: true },
    });
    const converted = destinationHoldDaysFromStored({
      days: config?.payoutDestinationHoldDays,
      hours: (config as any)?.payoutDestinationHoldHours,
    });
    // Nothing is written here. This was a read that rewrote its own row, and a GET that mutates is
    // the shape prefetchers, retries and the console's own refresh hit more than once - and a
    // cross-site GET can make an admin's browser perform it, which is what `check-route-guards`
    // refuses as a state-changing GET. The conversion happens once at boot, in initializeSiteConfig,
    // and again on any admin save; this read converts and answers, so a row still in hours is
    // reported in days from the first look either way.
    const stored = converted.fromHours ? converted.days : config?.payoutDestinationHoldDays;
    if (stored === undefined || stored === null) {
      return res.status(200).json(holdBody({ holdDays: PAYOUT_DESTINATION_HOLD_DAYS, stored: false }));
    }
    if (destinationHoldDaysOf(stored) === stored) {
      return res.status(200).json(holdBody({ holdDays: stored, stored: true }));
    }
    // A stored days value outside the band is not a decision, and the screen says which number it
    // found so an admin can see that 30 was typed where 3 was meant. An hours value is not this
    // case: it is read by the converter above and cleared at boot, because the row's unit moved
    // under it and the number somebody chose is still the number they chose. The figure reported
    // here is therefore always days - the band the code enforces - and never an hours figure read
    // as days. Nothing is written on this read; the boot pass is what clears the old field.
    return res.status(200).json(
      holdBody({
        holdDays: PAYOUT_DESTINATION_HOLD_DAYS,
        stored: false,
        invalidStoredHold: invalidStoredOf(stored),
      }),
    );
  } catch (error) {
    return next(error);
  }
};

export const updatePayoutDestinationHold = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    const raw = (req.body ?? {}).holdDays;
    // A form posts a string; an empty box is not a hold of zero, it is "nothing typed".
    if (typeof raw === "string" && raw.trim() === "") {
      return res.status(400).json({
        success: false,
        message: `Type a hold in days, from ${PAYOUT_DESTINATION_HOLD_BOUNDS.min} to ${PAYOUT_DESTINATION_HOLD_BOUNDS.max}. An empty box is not a hold.`,
      });
    }
    const holdDays = typeof raw === "string" ? Number(raw) : raw;

    if (destinationHoldDaysOf(holdDays) !== holdDays) {
      return res.status(400).json({
        success: false,
        message: `The hold has to be a whole number of days from ${PAYOUT_DESTINATION_HOLD_BOUNDS.min} to ${PAYOUT_DESTINATION_HOLD_BOUNDS.max}. Zero is not a shorter hold: a destination that opens at once is the takeover this setting exists to stop.`,
      });
    }

    const config = await prisma.site_config.findFirst({
      select: { id: true, payoutDestinationHoldDays: true },
    });
    const before = destinationHoldDaysOf(config?.payoutDestinationHoldDays) === config?.payoutDestinationHoldDays
      ? config!.payoutDestinationHoldDays
      : null;

    if (config) {
      await prisma.site_config.update({
        where: { id: config.id },
        data: {
          payoutDestinationHoldDays: holdDays,
          // An admin has now decided the figure, so the old unit's field is cleared in the same
          // write: whatever it held is superseded by a decision, and leaving it would leave a second
          // number on the row that a future reader might prefer.
          payoutDestinationHoldHours: null,
        },
      });
    } else {
      // The row is created at boot by initializeSiteConfig; a database that has none yet still has
      // to be settable rather than answering 500.
      await prisma.site_config.create({
        data: {
          categories: [],
          subCategories: {},
          payoutDestinationHoldDays: holdDays,
          payoutDestinationHoldHours: null,
        },
      });
    }

    await auditAdminAction(req, "settings.payout_destination_hold", {
      type: "settings",
      id: config?.id ?? "site_config",
      label: "payout destination hold",
    }, { holdDaysFrom: before, holdDaysTo: holdDays });

    return res.status(200).json(holdBody({ holdDays, stored: true }));
  } catch (error) {
    return next(error);
  }
};
