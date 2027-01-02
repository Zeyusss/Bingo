import { Response } from "express";
import prisma from "@packages/libs/prisma";
import { sendApiError } from "@packages/error-handler/send-api-error";
import {
  encryptIdentifier,
  identifierHashOf,
  lastFourOf,
} from "@packages/libs/crypto/payout-field-crypto";
import {
  PAYOUT_DESTINATION_HOLD_DAYS,
  canonicalIdentifierOf,
  destinationHoldDaysFromStored,
  destinationHoldEndsAt,
  destinationAuditEntry,
  destinationCapabilities,
  destinationCapability,
  destinationEditRefusal,
  destinationRefusal,
  destinationSummaryOf,
  maskIdentifier,
  unfinishedWithdrawalsWhere,
} from "@packages/utils/seller-payout-destinations";
import { logger } from "./shared";
import { writePayoutDestination } from "../../utils/payout-default-guard";
import { capsCommittedFor, capMethodHashOf, capShopIdOf, remainingCapsOf, type CapShopId } from "../../utils/withdrawal-caps";
import { MONEY_REFUSALS } from "@packages/utils/money-refusal-copy";

/**
 * The hold in force, from the admin setting with the starting value for anything unreadable.
 *
 * Read at the moment a destination is created, which is the only moment it matters: the date is
 * written onto the row, so a later change to the setting does not move a hold that is already
 * running - the same rule the release ladder's written date follows. A read that fails answers the
 * starting value rather than no hold, because a hold nobody could read is not evidence that a
 * takeover is safe.
 */
const destinationHoldDaysNow = async (): Promise<number> => {
  try {
    const config = await prisma.site_config.findFirst({
      // Both units: a document written before the rename keeps its hours, and this read is what a
      // payout's refusal is priced from - reading only the new field would open every destination
      // the moment the push landed.
      select: { payoutDestinationHoldDays: true, payoutDestinationHoldHours: true },
    });
    return destinationHoldDaysFromStored({
      days: config?.payoutDestinationHoldDays,
      hours: (config as any)?.payoutDestinationHoldHours,
    }).days;
  } catch (error: any) {
    logger.error(
      `Could not read the payout destination hold, so its starting value is in force: ${error?.message || error}`,
    );
    return PAYOUT_DESTINATION_HOLD_DAYS;
  }
};

// A seller's payout destinations: where their money can be sent.
//
// Three routes, and what each of them is careful about:
//
//   list     returns the masked form and the rail table, and nothing that opens a value.
//            The ciphertext and the hash never leave the database through this path, and
//            neither does the plaintext - the row keeps a last four and a mask.
//   create   refuses a destination no one could pay, encrypts the identifier before it is
//            written, starts the cooling period, writes the audit row and tells the seller
//            on their own notifications. Re-authentication is a guard in front of it
//            (packages/middleware/requireRecentReauth.ts), not a check inside it.
//   archive  the only way to retire a destination, because a request points at the row and
//            a deleted destination would leave a payout record pointing at nothing. It is
//            frozen while a withdrawal on it is open.
//
// No provider client is called from here, and none exists in this slice.

// Minted here, from the row this read returns, for the reason withdrawals.ts gives: the shop a cap is
// counted on comes out of the query rather than out of a string.
const shopIdFor = async (sellerId: string): Promise<CapShopId | null> => {
  const shop = await prisma.shops.findUnique({
    where: { sellerId },
    select: { id: true },
  });
  return shop ? capShopIdOf(shop) : null;
};

/** The seller's own list, plus the rails and whether each one can be paid today. */
export const listPayoutDestinations = async (req: any, res: Response, next: any) => {
  try {
    const shopId = await shopIdFor(req.seller.id);
    if (!shopId) return sendApiError(res, 404, MONEY_REFUSALS.noShopOnRead);

    const rows = await prisma.seller_payout_methods.findMany({
      where: { shopId },
      orderBy: { createdAt: "desc" },
    });
    // Filtered here rather than in the where clause: archivedAt is an optional column, and
    // Prisma on Mongo does not match `{ archivedAt: null }` against a row where the field
    // was never written (packages/libs/mongo/unset.ts). Reading the shop's few rows and
    // dropping the archived ones is the version that cannot silently hide a live row.
    const live = rows.filter((row: any) => !row.archivedAt);

    // What this shop has already sent to each recipient today and this month, so the withdrawals
    // screen can state a ceiling the request route will honour. The caps are the shop's, so the
    // screen's own shop is the whole population - and the sum is still computed here rather than in
    // the page, because the page does not read withdrawal rows and the two must not be able to
    // disagree. Two sums on each of the few rows a seller has, and only the figures leave here - the
    // hash stays in the database.
    const now = new Date();
    // The hold the screen states, read from the setting rather than from the constant: a screen
    // promising a day while the platform holds three would describe someone else's rule.
    const holdDays = await destinationHoldDaysNow();
    const destinations = await Promise.all(
      live.map(async (row: any) => {
        const committed = row.identifierHash
          ? await capsCommittedFor({ shopId, methodIdentifierHash: capMethodHashOf(row) }, now)
          : { sentTodayMinor: 0, sentThisMonthMinor: 0 };
        // The remainder, not the sum. The committed figure is this shop's own payouts to this
        // number today, and a screen that states its own ceiling needs the room that is left. The
        // raw number stays on the server.
        return { ...destinationSummaryOf(row), ...remainingCapsOf(row.type, committed) };
      }),
    );

    return res.status(200).json({
      success: true,
      destinations,
      // A fact about the shop, not a tally: the picker needs to tell "you archived the one you
      // had" from "you never saved one", and both arrive as an empty list. Nothing about those
      // rows travels with it - no id, no mask, no hash, and no count, which would answer a
      // question the seller did not ask on a screen that shows none of them.
      hasArchivedDestinations: rows.length > live.length,
      // Every rail, so the screen can show the ones the seller cannot use yet with the
      // reason instead of a dead option.
      rails: destinationCapabilities().map((entry) => ({
        type: entry.type,
        name: entry.name,
        family: entry.family,
        state: entry.state,
        payable: entry.payable,
        reason: entry.reason,
      })),
      // The real minutes to the calendar end, not days times twenty-four: on the day a DST change
      // falls that is an hour apart, and this figure is what the screen shows a seller.
      coolingMinutes: Math.round(
        (destinationHoldEndsAt(holdDays).getTime() - Date.now()) / 60000,
      ),
      // The setting's own unit, so the seller's form says the days an admin chose. It used to say
      // "120 hours" from a constant while the platform held whatever the setting said - the one
      // seller-facing sentence the unit change had not reached.
      holdDays,
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * Save a destination.
 *
 * Saving is allowed for a rail that cannot be paid yet - the seller keeps the address and
 * the capability decides what may be done with it - so a refusal here is about the shape of
 * the destination, not about whether the money can move today.
 */
export const createPayoutDestination = async (req: any, res: Response, next: any) => {
  try {
    const shopId = await shopIdFor(req.seller.id);
    if (!shopId) return sendApiError(res, 404, MONEY_REFUSALS.noShopOnDestinationSave);

    const body = req.body ?? {};
    const refusal = destinationRefusal(body);
    if (refusal) return sendApiError(res, 400, refusal);

    const capability = destinationCapability(body.type);
    if (!capability) return sendApiError(res, 400, "Choose where the money should go.");
    if (capability.state === "unsupported") {
      return sendApiError(res, 400, capability.reason ?? "This payout method is not available.");
    }

    // The canonical form, not the typed one. What is encrypted here is what the database keeps
    // and what the caps are keyed on, so "010 1234 5678" and "01012345678" have to arrive at
    // one row value and one hash: a hash over the typed string would give one wallet two
    // ceilings, and the ceiling is the thing the rail's 60,000 is enforced by.
    const identifier = canonicalIdentifierOf(body.type, body.identifier);
    let sealed: string;
    let hash: string;
    let last4: string;
    try {
      sealed = encryptIdentifier(identifier);
      hash = identifierHashOf(identifier);
      last4 = lastFourOf(identifier);
    } catch (error: any) {
      // The crypto module's messages name the field and never the value. Nothing more
      // specific is returned to the client: a misconfigured key is our problem.
      logger.error(
        `Could not seal a payout identifier for shop ${shopId}: ${error?.message || error}`,
      );
      return sendApiError(res, 500, "Payout destinations are not available right now.");
    }

    // The cooling period starts now, for every type: a new identifier is the thing a
    // takeover changes, so it is never payable in the same minute it appears. How long it runs is
    // the admin setting, read here and written onto the row - so a destination added under one hold
    // keeps it when the setting moves, and the seller's notification states the same number.
    const holdDays = await destinationHoldDaysNow();
    const payableAfter = destinationHoldEndsAt(holdDays);

    // One write, with the shop's default flag settled: the guard row inside
    // writePayoutDestination is what makes two concurrent creates that both ask to be the
    // default unable to both win. A transaction alone does not - see that file for the
    // measurement and the mechanism.
    const written = await writePayoutDestination(
      {
        shopId,
        sellerId: String(req.seller.id),
        type: String(body.type),
        holderName: String(body.holderName).trim(),
        label: String(body.label).trim(),
        identifierCiphertext: sealed,
        identifierHash: hash,
        identifierLast4: last4,
        bankCode: body.bankCode ? String(body.bankCode).trim() : null,
        bankTransactionType: body.bankTransactionType
          ? String(body.bankTransactionType).trim()
          : null,
        verifiedStatus: "unverified",
        payableAfter,
        isDefault: body.isDefault === true,
      },
      { shopId, wantsDefault: body.isDefault === true },
    );
    if (!written.ok) {
      return sendApiError(
        res,
        409,
        "Another change to your payout destinations is being saved right now. Try again in a moment.",
      );
    }
    const row = written.row;

    const masked = maskIdentifier(String(body.type), identifier);
    await prisma.seller_payout_audit.create({
      data: destinationAuditEntry({
        action: "added",
        shopId,
        sellerId: String(req.seller.id),
        actorId: String(req.seller.id),
        actorRole: "seller",
        methodId: String(row.id),
        type: String(body.type),
        changedFields: ["type", "holderName", "label", "identifier"],
        beforeMasked: null,
        afterMasked: masked,
      }),
    });

    // The seller hears about it on their own notifications, which is the same path the rest
    // of the seller notifications use. A failure here is logged and does not undo the
    // destination: the audit row already records the change, the cooling period still holds
    // the money, and a failed notice is a support message rather than a reason to leave the
    // seller with a row the request said had failed.
    try {
      await prisma.notifications.create({
        data: {
          title: "Payout destination added",
          message: `A payout destination was added to your shop: ${capability.name} ${masked}. It can be paid in ${holdDays} day${holdDays === 1 ? "" : "s"}. If this was not you, change your password and contact support.`,
          creatorId: String(req.seller.id),
          receiverId: String(req.seller.id),
          redirect_link: "/seller/wallet",
        },
      });
    } catch (error: any) {
      logger.error(
        `Could not notify seller ${req.seller.id} that payout destination ${row.id} was added: ${error?.message || error}`,
      );
    }

    return res.status(201).json({
      success: true,
      destination: destinationSummaryOf(row as any),
    });
  } catch (error) {
    return next(error);
  }
};

/** Retire a destination. Refused while a withdrawal on it is open. */
export const archivePayoutDestination = async (req: any, res: Response, next: any) => {
  try {
    const shopId = await shopIdFor(req.seller.id);
    if (!shopId) return sendApiError(res, 404, MONEY_REFUSALS.noShopOnDestinationRemove);

    const methodId = String(req.params.id ?? "");
    if (!methodId) return sendApiError(res, 400, "Choose the destination to remove.");

    const row = await prisma.seller_payout_methods.findFirst({
      where: { id: methodId, shopId },
    });
    if (!row) return sendApiError(res, 404, "That payout destination was not found.");
    if ((row as any).archivedAt) {
      return res.status(200).json({
        success: true,
        destination: destinationSummaryOf(row as any),
      });
    }

    // C5: the row is the record of where a withdrawal's money is going, so it is frozen
    // while any withdrawal on it is unfinished. Not a warning: a refusal.
    //
    // Row 1133. The read and the predicate are one change. This used to fetch only the two
    // states that mean "open" to a reader, so a withdrawal in a state nobody has classified
    // never reached destinationEditRefusal at all and the widened freeze did nothing for
    // exactly the rows it was written for. Both sides now read the same list.
    const open = await prisma.withdrawal_requests.findMany({
      where: unfinishedWithdrawalsWhere(methodId),
      select: { id: true, status: true },
    });
    const frozen = destinationEditRefusal({ openWithdrawals: open as any });
    if (frozen) return sendApiError(res, 409, frozen);

    const archivedAt = new Date();
    const updated = await prisma.seller_payout_methods.update({
      where: { id: methodId },
      data: { archivedAt },
    });

    await prisma.seller_payout_audit.create({
      data: destinationAuditEntry({
        action: "archived",
        shopId,
        sellerId: String(req.seller.id),
        actorId: String(req.seller.id),
        actorRole: "seller",
        methodId,
        type: String((row as any).type),
        changedFields: ["archivedAt"],
        beforeMasked: destinationSummaryOf(row as any).masked,
        afterMasked: null,
        at: archivedAt,
      }),
    });

    return res.status(200).json({
      success: true,
      destination: destinationSummaryOf(updated as any),
    });
  } catch (error) {
    return next(error);
  }
};
