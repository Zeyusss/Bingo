import { NextFunction, Request, Response } from "express";
import prisma from "@packages/libs/prisma";
import {
  TRUST_CASE_WINDOW_DAYS,
  TRUST_ESTABLISHED_WAIT_DAYS,
  TRUST_LADDER_BOUNDS,
  TRUST_LADDER_DEFAULTS,
  TRUST_NEW_SELLER_WAIT_DAYS,
  TRUST_RELEASE_BUFFER_DAYS,
  isTrustThreshold,
  trustThresholdsOf,
} from "@packages/utils/trust-ladder";
import { ladderCensus } from "@packages/libs/seller-trust";
import { auditAdminAction } from "../../utils/admin-audit";

/**
 * The trust ladder's four numbers, read and written by the admin dashboard.
 *
 * The waits themselves - fourteen days for a seller who has not earned the fast rung, two for one
 * who has - are constants, not settings: they are the shape of the decision, and a platform that
 * could quietly make the fast rung slower than the slow one has a ladder with no rungs. What an
 * admin can move is the four numbers that decide WHO is on the fast rung, and how long after a
 * delivery the money waits at the earliest. Bingo starts on a clean database, so those four are
 * starting values chosen from arithmetic rather than measured against a marketplace - which is
 * exactly why they have to be movable without a deploy.
 *
 * **Three states per number**, the same shape the withdrawal minimum uses: `stored: false` means
 * nobody has set it and the starting value is in force; a stored number is a decision; and a stored
 * number outside its band is not a decision at all, so it answers the starting value and the screen
 * names the value it could not use.
 */

const FIELDS = {
  minDeliveredOrders: {
    column: "trustEstablishedMinDeliveredOrders",
    label: "delivered orders for the fast rung",
  },
  maxCaseRateBps: {
    column: "trustEstablishedMaxCaseRateBps",
    label: "case-rate ceiling, in basis points",
  },
  minAccountAgeDays: {
    column: "trustEstablishedMinAccountAgeDays",
    label: "account age for the fast rung, in days",
  },
  releaseBufferDays: {
    column: "trustReleaseBufferDays",
    label: "days after delivery before money can release",
  },
} as const;

type FieldName = keyof typeof FIELDS;

const FIELD_NAMES = Object.keys(FIELDS) as FieldName[];

const startingValueOf = (field: FieldName): number =>
  field === "releaseBufferDays" ? TRUST_RELEASE_BUFFER_DAYS : TRUST_LADDER_DEFAULTS[field];

/** The four numbers as one object, keyed the way the ladder module and the body read them. */
const storedValuesOf = (config: any) =>
  Object.fromEntries(
    FIELD_NAMES.map((field) => [field, config?.[FIELDS[field].column]]),
  ) as Record<FieldName, unknown>;

/**
 * The census the card prints: how many sellers are on each rung, and what changing these numbers
 * cannot move.
 *
 * `releasesWritten` is the answer to the question an admin asks before touching a threshold - "does
 * this change money that has already been promised?" - and the answer is no: an earning's release
 * date is written onto its row when the order earns, and nothing recomputes it. The count is of the
 * earnings already dated in the future, which are the ones a nervous operator would expect to move.
 */
const censusOf = async () => {
  const [rows, paidNotDeliveredReply, releasesWrittenReply] = await Promise.all([
    ladderCensus(),
    prisma.orders.aggregateRaw({
      pipeline: [
        {
          $match: {
            status: "Paid",
            isDeleted: { $ne: true },
            deliveryStatus: { $ne: "Delivered" },
          },
        },
        { $count: "n" },
      ],
    }),
    prisma.ledger_entries.aggregateRaw({
      pipeline: [
        {
          $match: {
            entryType: "sale_earning",
            availableAt: { $gt: { $date: new Date().toISOString() } },
          },
        },
        { $count: "n" },
      ],
    }),
  ]);
  const countOf = (reply: unknown): number => {
    const rows2 = Array.isArray(reply) ? reply : [];
    const first: any = rows2[0];
    return typeof first?.n === "number" ? first.n : 0;
  };
  return {
    sellers: rows.length,
    established: rows.filter((row) => row.rung === "established").length,
    new: rows.filter((row) => row.rung === "new").length,
    override: rows.filter((row) => row.rung === "override").length,
    ordersPaidNotDelivered: countOf(paidNotDeliveredReply),
    releasesWritten: countOf(releasesWrittenReply),
  };
};

const ladderBody = async (config: any) => {
  const stored = storedValuesOf(config);
  const thresholds = trustThresholdsOf({
    minDeliveredOrders: stored.minDeliveredOrders,
    maxCaseRateBps: stored.maxCaseRateBps,
    minAccountAgeDays: stored.minAccountAgeDays,
    releaseBufferDays: stored.releaseBufferDays,
  });
  return {
    success: true,
    thresholds,
    // Which of the four a person actually set, so an empty box and a starting value are not the
    // same thing on the screen.
    stored: Object.fromEntries(
      FIELD_NAMES.map((field) => [field, stored[field] !== undefined && stored[field] !== null]),
    ) as Record<FieldName, boolean>,
    // A stored value the band refuses, named so an admin can see what was typed. Null means the
    // value in force is the one that was stored or the starting value, and nothing was rejected.
    invalidStored: Object.fromEntries(
      FIELD_NAMES.filter(
        (field) =>
          stored[field] !== undefined &&
          stored[field] !== null &&
          !isTrustThreshold(field, stored[field]),
      ).map((field) => [field, stored[field]]),
    ) as Partial<Record<FieldName, unknown>>,
    startingValues: Object.fromEntries(
      FIELD_NAMES.map((field) => [field, startingValueOf(field)]),
    ) as Record<FieldName, number>,
    bounds: TRUST_LADDER_BOUNDS,
    // The waits are the decision, not a setting: sent so the screen can print the ladder it is
    // editing rather than hardcoding two numbers of its own.
    waits: {
      newSellerDays: TRUST_NEW_SELLER_WAIT_DAYS,
      establishedDays: TRUST_ESTABLISHED_WAIT_DAYS,
    },
    caseWindowDays: TRUST_CASE_WINDOW_DAYS,
    census: await censusOf(),
  };
};

export const getTrustLadder = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const config = await prisma.site_config.findFirst({
      select: {
        trustEstablishedMinDeliveredOrders: true,
        trustEstablishedMaxCaseRateBps: true,
        trustEstablishedMinAccountAgeDays: true,
        trustReleaseBufferDays: true,
      },
    });
    return res.status(200).json(await ladderBody(config));
  } catch (error) {
    return next(error);
  }
};

export const updateTrustLadder = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const body = req.body ?? {};
    const data: Record<string, number> = {};
    const changed: FieldName[] = [];

    for (const field of FIELD_NAMES) {
      const raw = body[field];
      if (raw === undefined) continue;
      // A form posts a string. An empty box is "nothing typed" rather than zero - zero is a real
      // decision for three of these four (no volume needed, no case allowed, no age needed) and
      // reading an empty box as it would put every seller on the fast rung.
      if (typeof raw === "string" && raw.trim() === "") {
        return res.status(400).json({
          success: false,
          message: `Type a whole number for the ${FIELDS[field].label}, or leave the field out to keep the value in force. An empty box is neither.`,
        });
      }
      const value = typeof raw === "string" ? Number(raw) : raw;
      if (!isTrustThreshold(field, value)) {
        const bounds = TRUST_LADDER_BOUNDS[field];
        return res.status(400).json({
          success: false,
          message: `The ${FIELDS[field].label} has to be a whole number from ${bounds.min} to ${bounds.max}.`,
        });
      }
      data[FIELDS[field].column] = value;
      changed.push(field);
    }

    if (changed.length === 0) {
      return res.status(400).json({
        success: false,
        message: "Send at least one of the four numbers the ladder is decided on.",
      });
    }

    const config = await prisma.site_config.findFirst({
      select: {
        id: true,
        trustEstablishedMinDeliveredOrders: true,
        trustEstablishedMaxCaseRateBps: true,
        trustEstablishedMinAccountAgeDays: true,
        trustReleaseBufferDays: true,
      },
    });
    const before = trustThresholdsOf({
      minDeliveredOrders: config?.trustEstablishedMinDeliveredOrders,
      maxCaseRateBps: config?.trustEstablishedMaxCaseRateBps,
      minAccountAgeDays: config?.trustEstablishedMinAccountAgeDays,
      releaseBufferDays: config?.trustReleaseBufferDays,
    });

    const updated = config
      ? await prisma.site_config.update({ where: { id: config.id }, data })
      : // The row is created at boot by initializeSiteConfig; a database without one still has to be
        // settable rather than answering 500.
        await prisma.site_config.create({ data: { categories: [], subCategories: {}, ...data } });

    await auditAdminAction(
      req,
      "settings.trust_ladder",
      { type: "settings", id: config?.id ?? "site_config", label: "trust ladder" },
      { fields: changed, before, after: trustThresholdsOf(storedValuesOf(updated)) },
    );

    return res.status(200).json(await ladderBody(updated));
  } catch (error) {
    return next(error);
  }
};
