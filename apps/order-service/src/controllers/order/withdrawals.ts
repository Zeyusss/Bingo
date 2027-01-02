import type { Prisma } from "@prisma/client";
import { Response } from "express";
import { formatEgp } from "@packages/utils/currency";
import {
  PLATFORM_WITHDRAWAL_MINIMUM_MINOR,
  withdrawalMinimumRefusal,
} from "@packages/utils/withdrawal-minimum";
import { currentWithdrawalMinimum } from "../../utils/withdrawal-minimum";
import { RETIRED_DESTINATION_TYPES } from "@packages/utils/seller-payout-retired";
import prisma from "@packages/libs/prisma";
import { sendApiError } from "@packages/error-handler/send-api-error";
import { MONEY_REFUSALS } from "@packages/utils/money-refusal-copy";
import { rowAmountMinor, walletBalanceOf } from "@packages/utils/seller-ledger";
import {
  COUNTED_TOWARD_CAPS,
  isPayoutIssuer,
  withdrawalAmountRefusal,
} from "@packages/utils/seller-withdrawal";
import {
  accountCheckRefusal,
  coolingSentence,
  currencyRefusal,
  destinationAuditEntry,
  destinationDecisionRefusal,
  destinationSummaryOf,
  destinationVerificationWait,
  payoutCapabilityRefusal,
  withdrawalAvailabilityRefusal,
} from "@packages/utils/seller-payout-destinations";
import { currentWithdrawalsOpen } from "../../utils/withdrawals-open";
import { pendingRequestRowsFor, requestHistoryFor } from "../../utils/withdrawal-request-rows";
import {
  heldMinorForShop,
  reservedRefundHoldMinorForShop,
} from "../../utils/seller-ledger-write";
import { readShopLedgerWithGaps } from "../../utils/seller-ledger-gap";
import { commitWithdrawalRequest } from "../../utils/withdrawal-commit";
import { capsCommittedFor, capMethodHashOf, capShopIdOf, type CapShopId } from "../../utils/withdrawal-caps";
import { decideWithdrawalById } from "../../utils/withdrawal-decide";
import { withAdminNames, withShopAndSellerNames } from "../../utils/withdrawal-queue-names";
import { shopWalletFigures } from "../../utils/shop-wallet-figures";
import { shopsWithoutALiveDestination } from "../../utils/shops-without-a-live-destination";
import { attachDestinationFacts, attachShopFigures } from "../../utils/withdrawal-queue-figures";
import {
  notifyAdminsOfWithdrawalRequest,
  notifySellerOfWithdrawalDecision,
} from "../../utils/withdrawal-notify";
import { ACTION_SOURCE } from "@packages/utils/seller-withdrawal-decision";
import { writeAuditLog } from "@packages/libs/audit/audit-log";
import { adminAuditEntry } from "@packages/libs/audit/admin-action";
import { createLogger } from "@packages/libs/logs/structured-logger";

// The service's own logger, taken from the module that owns it rather than from ./shared: that
// module builds a Stripe client at import time, and a withdrawal handler has no use for one.
const logger = createLogger("order-service");

// The seller asking to be paid.
//
// What this route will not do is decide on its own how much the seller can take. The amount
// is checked against the wallet's own sum (packages/utils/seller-ledger.ts, the one place a
// balance is derived), against the rail's minimum and the recipient wallet's caps, and
// against the destination's cooling period - and the row it writes carries the destination
// as it read at that moment, so a later edit cannot redirect money that is already moving.
//
// The decision itself is a pure function (`decideWithdrawalRequest`) so every refusal can be
// read and tested in order without a database. The route gathers the facts and performs the
// write it is told to perform.

export type WithdrawalRecord = {
  id: string;
  shopId: string;
  sellerId: string;
  amountMinor: number;
  currency: string;
  methodId: string;
  methodType: string;
  methodIdentifierHash: string;
  methodMasked: string;
  status: string;
  requestedAt: Date;
  idempotencyKey: string;
};

/**
 * What the decision tells the route to do, discriminated on the status it answers with.
 *
 * A replay is a 200 and has no row to create; a new request is a 201 and carries the row, typed by
 * the schema. The arm used to be `create?: Record<string, unknown>` on both - an open record, and
 * optional - which meant the commit that writes a seller's payout row could not be checked against
 * anything, and a 200 that reached it was representable. Both of those are the type's job, not a
 * comment's.
 */
export type WithdrawalDecision =
  | { ok: false; status: number; message: string }
  | { ok: true; status: 200; replay: true }
  | {
      ok: true;
      status: 201;
      replay: false;
      create: Prisma.withdrawal_requestsUncheckedCreateInput;
    };

export type WithdrawalRequestInput = {
  now?: Date;
  shopId: string;
  sellerId: string;
  idempotencyKey: string;
  currency?: string | null;
  amountMinor: number;
  destination:
    | {
        id: string;
        type: string;
        masked: string;
        identifierHash: string;
        payableAfter?: Date | string | null;
        archivedAt?: Date | string | null;
      }
    | null;
  /** The request this idempotency key already names, when it names one. */
  existingForKey: Pick<
    WithdrawalRecord,
    "id" | "shopId" | "amountMinor" | "currency" | "methodId"
  > | null;
  /** What the wallet says is available, from walletBalanceOf with the same pending requests. */
  availableMinor: number;
  /** What this recipient has already taken today and this month, for the wallet caps. */
  sentTodayMinor?: number;
  sentThisMonthMinor?: number;
  /**
   * Whether withdrawals are open at all, from `currentWithdrawalsOpen()`. Absent means the caller
   * did not read the setting, which is a programming error rather than an open door - so the
   * refusal below treats it as closed, the same direction an unreadable value fails in.
   */
  withdrawalsOpen?: boolean;
  /**
   * The smallest withdrawal in force, from `currentWithdrawalMinimum()`. Absent means the caller
   * did not read it, which is a programming error rather than a decision - so it answers the
   * platform default, never "no minimum". A `0` here is an admin's decision that there is no floor
   * and the refusal below does not fire.
   */
  withdrawalMinimumMinor?: number | null;
  /** Whether that figure was set by an admin, so the refusal can say where it came from. */
  withdrawalMinimumConfigured?: boolean;
};


export const IDEMPOTENCY_KEY_MIN = 8;
export const IDEMPOTENCY_KEY_MAX = 128;

const keyRefusal = (key: unknown): string | null => {
  const value = typeof key === "string" ? key.trim() : "";
  if (value.length < IDEMPOTENCY_KEY_MIN || value.length > IDEMPOTENCY_KEY_MAX) {
    return "This request needs an idempotency key: a value the form makes once and reuses when it retries.";
  }
  if (!/^[A-Za-z0-9._:-]+$/.test(value)) {
    return "The idempotency key can only use letters, digits, dots, dashes, underscores and colons.";
  }
  return null;
};

/**
 * Every refusal, in the order a seller would meet them.
 *
 * The idempotency key comes first because a retry of a request that already exists must be
 * answered as a retry - with the same row, unchanged - rather than re-validated against a
 * destination that may have changed since. A key reused for a *different* amount or
 * destination is not a retry: it is a client bug or a second request wearing the first one's
 * name, so it is refused instead of silently swallowed.
 */
export const decideWithdrawalRequest = (
  input: WithdrawalRequestInput,
): WithdrawalDecision => {
  const now = input.now ?? new Date();

  const badKey = keyRefusal(input.idempotencyKey);
  if (badKey) return { ok: false, status: 400, message: badKey };

  const currency = String(input.currency ?? "EGP").trim().toUpperCase();
  const amount = Math.round(Number(input.amountMinor ?? 0));

  if (input.existingForKey) {
    const existing = input.existingForKey;
    if (String(existing.shopId) !== String(input.shopId)) {
      // Another shop's row is holding the key. Unreachable behind the (shop, key) read this
      // route performs, and kept in step with the arm that does reach it (the commit's
      // key-conflict below) rather than worded separately: the condition is the same one.
      return { ok: false, status: 409, message: MONEY_REFUSALS.requestKeyHeldElsewhere };
    }
    const same =
      Math.round(Number(existing.amountMinor)) === amount &&
      String(existing.currency) === currency &&
      String(existing.methodId) === String(input.destination?.id ?? "");
    if (!same) {
      return { ok: false, status: 409, message: MONEY_REFUSALS.requestRepeatsAnother };
    }
    return { ok: true, status: 200, replay: true };
  }

  const destination = input.destination;
  if (!destination || destination.archivedAt) {
    // A seller reaches this by archiving the destination in another tab and submitting from this
    // one, so "not found" reads as a broken link on a screen that listed the row a minute ago. It
    // says what happened to the rail, that nothing left the account, and what to do next - the
    // three things every failure sentence on a seller's money screen carries.
    return {
      ok: false,
      status: 404,
      message: "That payout destination is no longer available. Nothing was sent. Choose another destination.",
    };
  }

  const capabilityRefusal = payoutCapabilityRefusal(destination.type);
  if (capabilityRefusal) return { ok: false, status: 409, message: capabilityRefusal };

  const wrongCurrency = currencyRefusal(destination.type, currency);
  if (wrongCurrency) return { ok: false, status: 400, message: wrongCurrency };

  // One composer for the whole sentence - the rule and the instant it opens - so the page,
  // the ceiling module and this refusal cannot word the same wait three different ways.
  const cooling = coolingSentence({ payableAfter: destination.payableAfter, now });
  if (cooling) return { ok: false, status: 409, message: cooling };

  if (!Number.isFinite(amount) || amount <= 0) {
    return { ok: false, status: 400, message: "Enter an amount greater than zero." };
  }

  // The floor comes before the rail's own minimum and before the balance ceiling, because it is
  // the one bound that applies to every rail: the Paymob channels state theirs below, and a manual
  // bank transfer has none - which is how a request for one piastre reached a person typing it into
  // a bank. Zero is a setting here, not an absence: an admin who decided there is no floor gets no
  // refusal, and only an absent or unusable stored value falls back to the platform default.
  const floorMinor =
    typeof input.withdrawalMinimumMinor === "number"
      ? input.withdrawalMinimumMinor
      : PLATFORM_WITHDRAWAL_MINIMUM_MINOR;
  if (floorMinor > 0 && amount < floorMinor) {
    return {
      ok: false,
      status: 400,
      message: withdrawalMinimumRefusal({
        minimumMinor: floorMinor,
        amountMinor: amount,
        configured: input.withdrawalMinimumConfigured === true,
      }),
    };
  }

  // The EGP minimum and the recipient wallet's caps are stated per Paymob channel; a rail that is
  // not one of them has no figure here to check against, so this is skipped for it. The skip is
  // live, not dead: manual_bank_transfer ships live by default and payoutCapabilityRefusal above
  // returns null for it, so a manual request reaches the balance check below with no per-channel
  // minimum and no recipient cap behind it. Nothing in this controller refuses a manual amount for
  // being too small to be worth a transfer - the balance ceiling is the only bound it applies.
  if (isPayoutIssuer(destination.type)) {
    const amountRefusal = withdrawalAmountRefusal({
      issuer: destination.type,
      amountMinor: amount,
      sentTodayMinor: input.sentTodayMinor,
      sentThisMonthMinor: input.sentThisMonthMinor,
      currency,
    });
    if (amountRefusal) return { ok: false, status: 400, message: amountRefusal };
  }

  // A balance the caller did not read is not a zero balance. The refusal below names the ceiling,
  // so defaulting here would tell the seller they can request "up to 0.00 EGP" - a statement about
  // their money made from a figure nobody read. This refuses for the read, and says so.
  if (typeof input.availableMinor !== "number" || !Number.isFinite(input.availableMinor)) {
    return {
      ok: false,
      status: 409,
      message:
        "Your available balance could not be read just now, so this request cannot be checked. Nothing has been sent.",
    };
  }
  const available = Math.round(input.availableMinor);
  if (amount > available) {
    return {
      ok: false,
      status: 409,
      message: `You can request up to ${formatEgp(Math.max(0, available) / 100)} right now.`,
    };
  }

  // `=== true`, so a decision handed no reading of the switch refuses rather than paying out.
  const closed = withdrawalAvailabilityRefusal(input.withdrawalsOpen === true);
  if (closed) return { ok: false, status: 409, message: closed };

  return {
    ok: true,
    status: 201,
    replay: false,
    create: {
      shopId: String(input.shopId),
      sellerId: String(input.sellerId),
      amountMinor: amount,
      currency,
      // The snapshot: these four fields are the only thing the send path may read.
      methodId: String(destination.id),
      methodType: String(destination.type),
      methodIdentifierHash: String(destination.identifierHash),
      methodMasked: String(destination.masked),
      status: "pending",
      requestedAt: now,
      idempotencyKey: String(input.idempotencyKey).trim(),
    },
  };
};

// Minted here, from the row this read returns: the shop identity the caps are counted on comes out of
// one query rather than out of a string a caller could have put a destination hash into.
const shopIdFor = async (sellerId: string): Promise<CapShopId | null> => {
  const shop = await prisma.shops.findUnique({
    where: { sellerId },
    select: { id: true },
  });
  return shop ? capShopIdOf(shop) : null;
};

// The caps arithmetic lives in ../../utils/withdrawal-caps, beside the page's ceiling: the
// request route refuses on those sums and the withdrawals screen now states a ceiling from
// them, and two copies of the window would be two answers to "how much is left today".

/** Ask to be paid. */
export const requestWithdrawal = async (req: any, res: Response, next: any) => {
  try {
    const sellerId = String(req.seller.id);
    const shopId = await shopIdFor(sellerId);
    if (!shopId) return sendApiError(res, 404, MONEY_REFUSALS.noShopOnRequest);

    const now = new Date();
    const body = req.body ?? {};
    const idempotencyKey = typeof body.idempotencyKey === "string" ? body.idempotencyKey.trim() : "";
    const amountMinor = Math.round(Number(body.amountMinor));
    const currency = String(body.currency ?? "EGP").trim().toUpperCase();
    const methodId = typeof body.methodId === "string" ? body.methodId : "";

    // Read by (shop, key), never by key alone: the key is the seller's own client-supplied
    // value, so a key another shop happens to use is not this request's row. Reading it
    // globally is how a sequential request from a second shop was answered with the first
    // shop's withdrawal.
    const existing = idempotencyKey
      ? await prisma.withdrawal_requests.findUnique({
          where: { shopId_idempotencyKey: { shopId, idempotencyKey } },
        })
      : null;

    const destinationRow = methodId
      ? await prisma.seller_payout_methods.findFirst({ where: { id: methodId, shopId } })
      : null;

    // The same read the wallet screen does, but this route is deciding how much of the
    // shop's money a seller may ask for: a row it could not place in time is a row missing
    // from that answer, and asking for more than the shop holds is a payout the platform
    // cannot cover. So a gap stops the request here with a sentence rather than going on
    // with a figure nobody can stand behind.
    const ledgerRead = await readShopLedgerWithGaps(shopId);
    if (ledgerRead.gap.count > 0) {
      logger.error(
        `withdrawal request from shop ${shopId} refused: the ledger has ${ledgerRead.gap.count} row(s) with no readable date (${ledgerRead.gap.ids.join(", ")}), so the balance cannot be read in full`,
      );
      return sendApiError(res, 409, MONEY_REFUSALS.historyUnreadable);
    }
    const rows = ledgerRead.rows;
    const [heldMinor, refundReservedMinor, pendingRows, withdrawalMinimum, withdrawalsOpen] =
      await Promise.all([
      heldMinorForShop(shopId),
      // The same hold the wallet screen subtracts, read the same way: the request route
      // must offer exactly the figure the screen shows, or a seller can be allowed to ask
      // for the share of a refund the platform has already committed to give back.
      reservedRefundHoldMinorForShop(shopId),
      // The same set the wallet's available figure subtracts (wallet.ts reads
      // COUNTED_TOWARD_CAPS): approval writes no ledger debit, so an approved request is
      // money that is spoken for and must keep refusing the next one. Counting "pending"
      // alone let a shop with an approved request ask for the same money twice. Both id forms
      // on the shop, so a request written by a seed or a restore is not invisible here and
      // offered again.
      pendingRequestRowsFor(prisma, shopId, COUNTED_TOWARD_CAPS),
      currentWithdrawalMinimum(),
      // Whether the door is open, read with the rest so a shut intake costs no extra round
      // trip on the screen a seller submits from. The decision below takes it as an argument:
      // it does not read the setting itself, so the refusal cannot be made on a value nobody
      // read.
      currentWithdrawalsOpen(),
    ]);
    // The floor, read here rather than inside the decision so the pure function stays pure and its
    // cases can drive both states of the setting without a database.
    // A pending request whose amount was not read is not a request for nothing: this figure is
    // subtracted from available and checked against the rail's caps, so a row read as zero both
    // overstates what the seller can ask for and understates what has already been asked for.
    const pendingRequestMinor = pendingRows.reduce(
      (total: number, row: any) => total + rowAmountMinor(row.amountMinor, "pendingRequestMinor"),
      0,
    );
    const balance = walletBalanceOf(rows, {
      now,
      heldMinor,
      pendingRequestMinor,
      refundReservedMinor,
    });

    // One function for the cap sums, called by this route and by the destinations list the
    // page builds its ceiling from: two readers of one number, so a paid payout that still
    // occupies the cap cannot count for the screen and not for the refusal. Both pass this shop,
    // because the cap is the shop's: another shop paying out to the same wallet is another seller's
    // money and does not narrow this one's room.
    const { sentTodayMinor, sentThisMonthMinor } = destinationRow
      ? await capsCommittedFor(
          { shopId, methodIdentifierHash: capMethodHashOf(destinationRow as any) },
          now,
        )
      : { sentTodayMinor: 0, sentThisMonthMinor: 0 };

    const decision = decideWithdrawalRequest({
      now,
      shopId,
      sellerId,
      idempotencyKey,
      currency,
      amountMinor,
      destination: destinationRow
        ? {
            id: String((destinationRow as any).id),
            type: String((destinationRow as any).type),
            masked: requireMasked(destinationRow as any),
            identifierHash: String((destinationRow as any).identifierHash),
            payableAfter: (destinationRow as any).payableAfter ?? null,
            archivedAt: (destinationRow as any).archivedAt ?? null,
          }
        : null,
      existingForKey: existing
        ? {
            id: String((existing as any).id),
            shopId: String((existing as any).shopId),
            amountMinor: Number((existing as any).amountMinor),
            currency: String((existing as any).currency ?? "EGP"),
            methodId: String((existing as any).methodId),
          }
        : null,
      availableMinor: balance.availableMinor,
      sentTodayMinor,
      sentThisMonthMinor,
      withdrawalMinimumMinor: withdrawalMinimum.minimumMinor,
      withdrawalMinimumConfigured: withdrawalMinimum.configured,
      withdrawalsOpen,
    });

    if (!decision.ok) return sendApiError(res, decision.status, decision.message);
    if (decision.replay) {
      return res.status(200).json({
        success: true,
        replay: true,
        // The state of the account, not a refusal: the seller cannot check it themselves, so
        // the only useful thing to say is that the payout waits until the platform has.
        notice: destinationVerificationWait((destinationRow as any)?.verifiedStatus ?? null),
        withdrawal: withdrawalView(existing as any),
      });
    }

    // The decision above read the balance once, and two requests made at the same moment
    // both read it. The commit is what enforces the cap: it re-reads this shop's pending
    // total inside a transaction no other request for the same shop can commit alongside,
    // and refuses the one that no longer fits. The idempotency key is a different guard -
    // it stops the same request being written twice, not two requests.
    // `pendingRequestMinor: 0` because the commit adds this shop's pending total itself, but
    // the reserved-refund hold is not a request and nothing else will subtract it: without it
    // here the cap is looser than the decision above, which bounded one request at the held
    // figure. Two requests in flight - 27000 and 18000 against 27000 available - would both
    // pass the decision and both commit, leaving 45000 pending against 27000 available, 18000
    // of it the share this patch exists to hold.
    const headroomCapMinor = walletBalanceOf(rows, {
      now,
      heldMinor,
      pendingRequestMinor: 0,
      refundReservedMinor,
    }).availableMinor;
    const committed = await commitWithdrawalRequest(
      // Typed by the decision's 201 arm, so the cast that opened it up here is gone: the commit's
      // parameter and the row the decision builds are the same schema type now.
      decision.create,
      idempotencyKey,
      { shopId, capMinor: headroomCapMinor },
    );
    if (!committed.ok) {
      if (committed.reason === "key-conflict") {
        // The live arm: the commit answers key-conflict only when the colliding row belongs to
        // a different shop, so there is no earlier withdrawal of this seller's to name. Which
        // shop's row holds the key is not this caller's business, and starting again works -
        // the page mints a fresh id per submit.
        return sendApiError(res, 409, MONEY_REFUSALS.requestKeyHeldElsewhere);
      }
      if (committed.reason === "busy") {
        return sendApiError(res, 409, MONEY_REFUSALS.withdrawalInProgress);
      }
      if (committed.reason === "destination-closed") {
        // The same sentence the decision composes, handed back unchanged: the commit refused because
        // the destination stopped being open between the read and the write, and the seller needs the
        // rule and the instant it opens, not a second wording of them.
        return sendApiError(res, 409, committed.message);
      }
      const headroom = Math.max(0, headroomCapMinor - committed.pendingMinor);
      return sendApiError(res, 409, `You can request up to ${formatEgp(headroom / 100)} right now.`);
    }
    // Two literal statuses rather than one computed one: the error census reads this file
    // and a computed status it cannot resolve reads as a failure with no message.
    if (committed.replay) {
      return res.status(200).json({
        success: true,
        replay: true,
        notice: destinationVerificationWait((destinationRow as any)?.verifiedStatus ?? null),
        withdrawal: withdrawalView(committed.row as any),
      });
    }
    // The admin hears about a new request, once: a replay is the same request arriving twice,
    // and the notice for it went with the write that created the row. Best effort inside the
    // helper, so a notice that cannot be written never turns a committed request into an
    // error the seller would retry.
    await notifyAdminsOfWithdrawalRequest(committed.row as any, logger);
    return res.status(201).json({
      success: true,
      replay: false,
      notice: destinationVerificationWait((destinationRow as any)?.verifiedStatus ?? null),
      withdrawal: withdrawalView(committed.row as any),
    });
  } catch (error) {
    return next(error);
  }
};

/** The seller's own requests, newest first. Masked snapshot only. */
export const listShopWithdrawals = async (req: any, res: Response, next: any) => {
  try {
    const shopId = await shopIdFor(String(req.seller.id));
    if (!shopId) return sendApiError(res, 404, MONEY_REFUSALS.noShopOnRead);

    // The seller's own record of what they asked for. A request missing from it is the kind of
    // wrong that makes someone distrust the whole screen, so this reads both id forms too.
    const rows = await requestHistoryFor(prisma, shopId, 50);
    return res.status(200).json({
      success: true,
      // Whether a seller can send a new request at all. This list answers "why is nothing
      // coming through" for the seller who is asking, and without this it answers with an
      // empty list: a closed intake and a quiet one look the same. Read from the same setting
      // the request route refuses on, so the list and the endpoint cannot disagree.
      withdrawalsOpen: await currentWithdrawalsOpen(),
      withdrawals: rows.map((row: any) => withdrawalView(row)),
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * The admin queue: what is waiting to be paid.
 *
 * Read-only and masked. An admin cannot edit a destination anywhere in this service, and
 * this read cannot hand them an identifier to edit: the row's hash and ciphertext are not
 * selected at all, and the only identifier-shaped field it returns is the masked snapshot
 * the request wrote.
 *
 * What it does return about the destination is what the person releasing the money has to
 * read: how old it is, the name on the account, and whether that account has been checked.
 * The name is the whole point of the check - the admin compares it against the seller's
 * reviewed identity documents - and a screen that shows a masked number without it asks
 * someone to send money to an account they cannot see the owner of.
 */
export const adminWithdrawalQueue = async (req: any, res: Response, next: any) => {
  try {
    // Two queues behind one route, named by the query rather than by a second path. The
    // waiting queue is what the route answered before, so a caller that sends nothing reads
    // exactly what it read; "paid" is the only other scope and it is the one no admin screen
    // could reach: a row leaves the waiting queue the moment it is paid, so the answer to
    // "what did we pay this shop, when, and under which reference" was nowhere.
    const scope = String(req.query?.status ?? "waiting").trim().toLowerCase();
    if (scope !== "waiting" && scope !== "paid") {
      return sendApiError(res, 400, `Unknown queue scope "${scope}". Use waiting or paid.`);
    }
    const paid = scope === "paid";
    // A rail we no longer pay on is a request nobody can settle, and the row is invisible
    // to the queue unless it happens to fall in the hundred oldest: nothing in the decide
    // path, the seller list, the pay path or the notifications reads retirement, so a
    // request approved on a retired rail sits there until a person scrolls to it. The
    // filter is here rather than on the screen because a screen-side filter over the
    // hundred rows it was given can only find the rows an admin can already see.
    const rail = String(req.query?.rail ?? "").trim().toLowerCase();
    if (rail && rail !== "retired") {
      return sendApiError(res, 400, `Unknown rail filter "${rail}". Use retired.`);
    }
    if (rail === "retired" && paid) {
      return sendApiError(
        res,
        400,
        "The retired-rail filter reads the waiting queue. Settled rows are not waiting on anything.",
      );
    }
    const retiredRail = rail === "retired";
    const rows = await prisma.withdrawal_requests.findMany({
      where: paid
        ? { status: "paid" }
        : {
            status: { in: ["pending", "approved"] },
            // Read by the row's own snapshot of the destination type, which is what the
            // send path reads too: editing the destination after the request cannot make
            // a retired rail look live on a row that is already waiting.
            ...(retiredRail ? { methodType: { in: [...RETIRED_DESTINATION_TYPES] } } : {}),
          },
      // Waiting rows are oldest first, because the oldest request has waited longest. A
      // settled row is read the other way round: what was paid last is the row an admin
      // checks against a bank line, so the paid scope reads newest first.
      orderBy: paid ? { settledAt: "desc" } : { requestedAt: "asc" },
      // One more than the page shows: with exactly 100 waiting requests `rows.length >= 100`
      // claimed the list had been cut and the screen promised a rest that was empty. The
      // 101st row is read only to answer that question and is not returned.
      take: 101,
      select: {
        id: true,
        shopId: true,
        sellerId: true,
        amountMinor: true,
        currency: true,
        methodId: true,
        methodType: true,
        methodMasked: true,
        status: true,
        requestedAt: true,
        decidedAt: true,
        decidedBy: true,
        // The payer, on its own column since the pay write stopped overwriting the approver. The
        // queue is the screen that has to show which admin approved a request and which one paid
        // it, and until this cut the second name was lost the moment it was written.
        paidBy: true,
        decisionNote: true,
        payoutReference: true,
        // The promise stored at approval. The seller reads it; the admin paying had no way to
        // see it again, so the one screen that has to honour it could not read it.
        settlementExpectation: true,
        // What the rail actually paid. The refusal is decided on this figure, so a row that
        // settled below the request must print the same number the decision used.
        settledMinor: true,
        // When the money left. The paid scope sorts on it and the row prints it, and it was
        // never selected here - the waiting queue had no paid row to read it from.
        settledAt: true,
        // Set when the pay transition refused because the wallet no longer covered it. The
        // request keeps its approved status, so this is the only thing on the row that says
        // the approval already failed to pay.
        payRefusedAt: true,
        payRefusedAvailableMinor: true,
        payRefusedSettledMinor: true,
      },
    });
    const page = rows.length > 100 ? rows.slice(0, 100) : rows;
    // Two batched reads for the whole page, never one per row: the queue is up to 100 rows
    // and a per-row lookup is 200 round trips on the screen an admin pays from.
    const shopIds = [...new Set(page.map((row) => String(row.shopId)))];
    const sellerIds = [...new Set(page.map((row) => String(row.sellerId)))];
    const methodIds = [...new Set(page.map((row) => String(row.methodId)))];
    const [shops, sellers, methods] = await Promise.all([
      prisma.shops.findMany({ where: { id: { in: shopIds } }, select: { id: true, name: true } }),
      prisma.sellers.findMany({
        where: { id: { in: sellerIds } },
        select: { id: true, name: true },
      }),
      prisma.seller_payout_methods.findMany({
        where: { id: { in: methodIds } },
        // The name on the account and the check state, beside the age. holderName is what the
        // admin compares against the seller's identity documents before the account check can
        // be recorded; verifiedStatus is whether that has been done. Neither opens a value:
        // the identifier itself is not selected here and never leaves the database.
        select: {
          id: true,
          createdAt: true,
          holderName: true,
          verifiedStatus: true,
          // When this destination opens. A request on a destination still inside its hold cannot
          // be committed, so an operator looking at a queue that is not moving needs the date
          // beside the row rather than a support ticket asking why.
          payableAfter: true,
        },
      }),
    ]);
    // What each shop holds, read once per distinct shop on the page rather than once per row,
    // so an admin deciding whether to send money sees the figure at the moment they decide.
    // A shop whose read fails carries null and the screen shows a dash: a missing figure must
    // read as missing, not as zero, on the screen that releases money.
    // The two admins a row's history names, read once for the page like the shop and seller names
    // beside them: an id alone is not something an operator can act on, and a per-row lookup is two
    // hundred round trips on the screen that releases money.
    const adminIds = [
      ...new Set(
        page
          .flatMap((row: any) => [row.decidedBy, row.paidBy])
          .filter((id: unknown) => Boolean(id))
          .map((id: unknown) => String(id)),
      ),
    ];
    const admins = adminIds.length
      ? await prisma.users.findMany({
          where: { id: { in: adminIds } },
          select: { id: true, name: true },
        })
      : [];
    const figuresByShop = new Map<
      string,
      Awaited<ReturnType<typeof shopWalletFigures>> | null
    >();
    // Eight shops at a time rather than all of them at once: the page has nobody waiting on
    // it, and opening a hundred ledgers and their holds simultaneously to save a second of
    // wall clock is how one page becomes everyone's load.
    for (let start = 0; start < shopIds.length; start += 8) {
      await Promise.all(
        shopIds.slice(start, start + 8).map(async (shopId) => {
          try {
            figuresByShop.set(shopId, await shopWalletFigures(shopId));
          } catch (error) {
            console.error("admin withdrawal queue: shop figures unread", shopId, error);
            figuresByShop.set(shopId, null);
          }
        }),
      );
    }
    // How many waiting requests are on a retired rail, counted over the whole queue and not
    // the page: this is the number that has to be able to say "there are three" when none of
    // the three is in the hundred the screen was given.
    const retiredRailCount = paid
      ? null
      : await prisma.withdrawal_requests.count({
          where: { status: { in: ["pending", "approved"] }, methodType: { in: [...RETIRED_DESTINATION_TYPES] } },
        });
    return res.status(200).json({
      success: true,
      // Which queue this is, so the screen that asked for paid rows cannot print them under
      // the heading of the waiting ones.
      scope,
      // Null on the paid scope: a settled row is not waiting on a rail.
      retiredRail:
        retiredRailCount === null
          ? null
          : { count: retiredRailCount, types: [...RETIRED_DESTINATION_TYPES] },
      withdrawals: attachDestinationFacts(
        attachShopFigures(
          withAdminNames(withShopAndSellerNames(page, shops, sellers), admins),
          figuresByShop,
        ),
        methods,
      ),
      // Whether a seller can send a new request at all, which is the console's own question:
      // an operator watching "Waiting" sit at the same number reads an empty queue as a quiet
      // one unless something says the intake is shut. This payload is the one the console's
      // banner reads, and until now it did not carry the flag at all - the seller's own list
      // beside this handler did, so the banner was reading a field its route never sent.
      withdrawalsOpen: await currentWithdrawalsOpen(),
      // Every figure on this page was read in this one request, so one timestamp covers them
      // all. The screen prints it, because a balance read at page load is a decision aid that
      // goes stale while the tab sits open - and it can never be the guard.
      figuresAsOf: new Date().toISOString(),
      // The queue takes the 100 oldest waiting requests, or the 100 most recently settled ones.
      // Saying so is the difference between a list that is complete and a list nobody can tell
      // was cut - and the extra row read above is what makes the sentence true rather than a
      // guess.
      hasMore: rows.length > 100,
    });
  } catch (error) {
    return next(error);
  }
};

/**
 * The shops that cannot withdraw at all: every destination they saved is on a rail we no longer
 * pay, or they saved none.
 *
 * Its own read, not a wider queue payload. The queue is request-shaped - one row per request,
 * with the destination's age and the name on the account - and a shop with a balance and no
 * request is not a row on it; putting that fact on the queue's response would have made one
 * screen carry two shapes and one count mean two things. The selection lives in
 * `shops-without-a-live-destination.ts` so it can be driven without HTTP.
 */
export const adminShopsWithoutALiveDestination = async (req: any, res: Response, next: any) => {
  try {
    const read = await shopsWithoutALiveDestination(prisma);
    return res.status(200).json({
      success: true,
      shops: read.rows,
      // Over the whole selection rather than the page: this is the figure that has to be able to
      // say "there are three" when none of the three is in the rows the screen was given.
      count: read.count,
      limit: read.limit,
      hasMore: read.hasMore,
      types: [...RETIRED_DESTINATION_TYPES],
      // Every figure here was read in this one request, so one timestamp covers them all. The
      // screen prints it for the same reason the queue does: a balance read at page load goes
      // stale while the tab sits open, and it can never be the guard.
      figuresAsOf: new Date().toISOString(),
    });
  } catch (error) {
    return next(error);
  }
};

// The masked line comes from the destination module, never recomputed here from the last
// four, so a type that masks whole (the national ID) cannot be shown as a last four by a
// second implementation.
const requireMasked = (row: any): string => destinationSummaryOf(row).masked;

const withdrawalView = (row: any) =>
  row
    ? {
        id: String(row.id),
        amountMinor: Number(row.amountMinor),
        currency: String(row.currency ?? "EGP"),
        methodType: String(row.methodType),
        methodMasked: String(row.methodMasked),
        status: String(row.status),
        requestedAt: row.requestedAt ?? null,
        decidedAt: row.decidedAt ?? null,
        // The note is the seller's copy of a decision that went against them, and it is written
        // for them on a declined or a failed row, where the screen prints it under the chip. On a
        // paid row it is the admin's account of how the money moved: internal, and required there
        // on a retired rail. Nothing renders it on a paid row, but leaving it in the payload puts
        // it in the seller's browser and in devtools, so it is left out of the response rather
        // than out of the rendering.
        ...(String(row.status) === "declined" || String(row.status) === "failed"
          ? { decisionNote: row.decisionNote ?? null }
          : {}),
        settledMinor: row.settledMinor ?? null,
        payRefusedAt: row.payRefusedAt ?? null,
        payRefusedAvailableMinor: row.payRefusedAvailableMinor ?? null,
        payRefusedSettledMinor: row.payRefusedSettledMinor ?? null,
        settlementExpectation: row.settlementExpectation ?? null,
        payoutReference: row.payoutReference ?? null,
        settledAt: row.settledAt ?? null,
      }
    : null;

/**
 * The platform's decision on one request: approve, decline, pay, or record that the payout
 * the rail was asked for did not arrive. Each action is legal from exactly one state, and
 * the write is a conditional update on that state, so two admins pressing at once produce
 * one transition and the second reads "already ..." instead of overwriting the first.
 */
export const adminDecideWithdrawal = async (req: any, res: Response, next: any) => {
  try {
    const id = String(req.params.id ?? "").trim();
    if (!id) return sendApiError(res, 400, MONEY_REFUSALS.withdrawalRequestNotNamed);
    const body = req.body ?? {};
    const action = String(body.action ?? "").trim();

    // The verification promise, enforced on the two actions that commit money.
    //
    // The schema says a payout to an unchecked destination waits until it is verified, and
    // until now nothing read the state at all. It is read here, before the decision, so the
    // refusal is the admin's to act on: they check the name on the account against the
    // seller's identity documents and record that on the request, and the same button then
    // works. Only when the request is in the state this action moves from, so a request that
    // is already paid still answers "already paid" rather than a true but useless sentence
    // about an account that is no longer going to receive anything.
    if (action === "approve" || action === "pay") {
      const request = await prisma.withdrawal_requests.findUnique({
        where: { id },
        select: { methodId: true, status: true },
      });
      const from = ACTION_SOURCE[action as keyof typeof ACTION_SOURCE];
      if (request && String(request.status) === from) {
        const destination = await prisma.seller_payout_methods.findUnique({
          where: { id: String(request.methodId) },
          select: { verifiedStatus: true, archivedAt: true },
        });
        // An account that was checked and has since been archived still gets the money: the
        // request was made against the account the seller named while it was live, and a
        // refusal here would leave an approved request that can be neither paid nor declined.
        // What archiving does block is the check itself, so an account nobody checked and that
        // has since been removed is refused with the one action left - a decline.
        const unchecked = destinationDecisionRefusal({
          verifiedStatus: destination?.verifiedStatus ?? null,
          gone: !destination || Boolean((destination as any).archivedAt),
        });
        if (unchecked) return sendApiError(res, 409, unchecked);
      }
    }

    const outcome = await decideWithdrawalById({
      id,
      action: action as any,
      actor: "admin",
      actorId: req.admin?.id ? String(req.admin.id) : null,
      note: body.note ?? null,
      settledMinor: body.settledMinor ?? null,
      payoutReference: body.payoutReference ?? null,
      settlementExpectation: body.settlementExpectation ?? null,
      customerBearsFees:
        typeof body.customerBearsFees === "boolean" ? body.customerBearsFees : null,
    });
    if (!outcome.ok) {
      if (outcome.reason === "lost-claim") {
        return sendApiError(
          res,
          409,
          "This request changed while you were deciding it. Reload the queue and decide again. Nothing was changed by this click.",
        );
      }
      return sendApiError(res, outcome.status, outcome.message);
    }

    // Who decided it, in the trail every other admin action already leaves. The money decisions are
    // taken here, in this service, and until now they recorded the admin on the request's own row and
    // nowhere else: the activity page could not answer "which money decisions did this admin take",
    // and a refusal carried no actor at all. Written after the decision has committed and best effort,
    // because a trail that failed must not turn a recorded decision into an error the admin retries;
    // the vocabulary and the row shape are the admin service's own, shared through `packages/libs`.
    const auditedActions = {
      approve: "withdrawal.approve",
      decline: "withdrawal.refuse",
      pay: "withdrawal.pay",
      // The rail's answer, recorded by a person: the request leaves approved without the money
      // arriving, and the seller is told why.
      fail: "withdrawal.fail",
    } as const;
    const auditAction = auditedActions[action as keyof typeof auditedActions];
    if (auditAction) {
      try {
        await writeAuditLog(
          adminAuditEntry(
            { id: req.admin?.id ? String(req.admin.id) : null, requestId: req.requestId },
            auditAction,
            { type: "withdrawal_request", id: String(id) },
            {
              statusFrom: ACTION_SOURCE[action as keyof typeof ACTION_SOURCE],
              statusTo: String((outcome as any).withdrawal?.status ?? ""),
              amountMinor: Number((outcome as any).withdrawal?.amountMinor ?? 0),
            },
          ),
        );
      } catch (error: any) {
        logger.error(
          `withdrawal ${id} was ${action}d but its audit row could not be written (${error?.message ?? error}); the decision stands and the row names the admin`,
        );
      }
    }
    // The seller hears every decision about their own request, and only the decisions an
    // admin makes: a cancel is the seller's own act and the page already says what happened.
    // Best effort inside the helper, because the row is already written and a notice that
    // fails must not turn a recorded decision into an error an admin would retry.
    await notifySellerOfWithdrawalDecision(outcome.withdrawal, action as any, logger);
    return res.status(200).json({ success: true, withdrawal: withdrawalView(outcome.withdrawal) });
  } catch (error) {
    return next(error);
  }
};

/** The seller's own way out of a request they no longer want: only their own, only pending. */
export const sellerCancelWithdrawal = async (req: any, res: Response, next: any) => {
  try {
    const shopId = await shopIdFor(String(req.seller.id));
    const id = String(req.params.id ?? "").trim();
    if (!shopId) return sendApiError(res, 403, MONEY_REFUSALS.noShopOnCancel);
    if (!id) return sendApiError(res, 400, MONEY_REFUSALS.withdrawalRequestNotNamed);
    const row = await prisma.withdrawal_requests.findUnique({
      where: { id },
      select: { id: true, shopId: true },
    });
    if (!row) return sendApiError(res, 404, "That request does not exist.");
    if (String(row.shopId) !== String(shopId)) {
      // The same words as a missing row: another shop's request is not this caller's to see.
      return sendApiError(res, 404, "That request does not exist.");
    }
    const outcome = await decideWithdrawalById({
      id,
      action: "cancel",
      actor: "seller",
      actorId: req.seller?.id ? String(req.seller.id) : null,
    });
    if (!outcome.ok) {
      if (outcome.reason === "lost-claim") {
        return sendApiError(
          res,
          409,
          "This request changed while you were cancelling it. Reload your withdrawals to see where it stands.",
        );
      }
      return sendApiError(res, outcome.status, outcome.message);
    }
    return res.status(200).json({ success: true, withdrawal: withdrawalView(outcome.withdrawal) });
  } catch (error) {
    return next(error);
  }
};

/**
 * Record that a person checked the account a payout is going to.
 *
 * This is the action that satisfies the promise on seller_payout_methods - a payout to an
 * unchecked destination waits - and the only thing in the product that sets the state. What
 * the person is asserting, said plainly because a button that means nothing is a rubber stamp
 * within a week: that the name on the account (holderName, which the queue now prints beside
 * the masked number) matches the seller's own name as reviewed on the verifications screen -
 * the ID front and back, the personal photo, the signed contract. With no reviewed identity
 * there is nothing to compare the name against, so this refuses rather than accepting a click
 * that checked nothing.
 *
 * Keyed on the request and not on a destination id, on purpose: no route acts on a destination
 * id handed to an admin - the queue strips it - and a request is the only thing that puts a
 * destination in front of a person at all.
 */
export const adminVerifyWithdrawalDestination = async (req: any, res: Response, next: any) => {
  try {
    const id = String(req.params.id ?? "").trim();
    if (!id) return sendApiError(res, 400, "Which request? Nothing was checked.");

    const request = await prisma.withdrawal_requests.findUnique({
      where: { id },
      select: {
        id: true,
        shopId: true,
        sellerId: true,
        methodId: true,
        methodType: true,
        status: true,
      },
    });
    if (!request) return sendApiError(res, 404, "That request does not exist.");
    // Only while the payout is still going somewhere: a decided request has nothing left to
    // check, and recording a check against it would say the money was sent to an account
    // somebody looked at when the row is already closed.
    const status = String(request.status ?? "");
    if (status !== "pending" && status !== "approved") {
      return sendApiError(
        res,
        409,
        "This request is already decided, so there is nothing left to check. Nothing was changed.",
      );
    }

    const method = await prisma.seller_payout_methods.findUnique({
      where: { id: String(request.methodId) },
    });
    if (!method || (method as any).archivedAt) {
      return sendApiError(
        res,
        409,
        "The account this request was made to is gone, so there is nothing to check. Decline the request instead.",
      );
    }
    const before = destinationSummaryOf(method as any);
    if (before.verifiedStatus === "verified") {
      // Recording the same check twice is not an error: two admins working the queue, or a
      // click that was retried, both mean the account is checked and the payout may go.
      return res.status(200).json({
        success: true,
        alreadyVerified: true,
        destination: before,
      });
    }

    const seller = await prisma.sellers.findUnique({
      where: { id: String(request.sellerId) },
      select: { verificationStatus: true },
    });
    const refusal = accountCheckRefusal({
      verificationStatus: (seller as any)?.verificationStatus ?? null,
    });
    if (refusal) return sendApiError(res, 409, refusal);

    const at = new Date();
    const updated = await prisma.seller_payout_methods.update({
      where: { id: String(request.methodId) },
      data: { verifiedStatus: "verified", verifiedAt: at },
    });

    // The trail, because the whole value of the check is that a person can be asked about it
    // afterwards: who said the account was checked, when, and which account.
    await prisma.seller_payout_audit.create({
      data: destinationAuditEntry({
        action: "verified",
        shopId: String(request.shopId),
        sellerId: String(request.sellerId),
        actorId: String(req.admin?.id ?? ""),
        actorRole: "admin",
        methodId: String(request.methodId),
        type: String((method as any).type ?? request.methodType ?? ""),
        changedFields: ["verifiedStatus"],
        beforeMasked: before.masked,
        afterMasked: before.masked,
        at,
      }),
    });

    return res.status(200).json({
      success: true,
      alreadyVerified: false,
      destination: destinationSummaryOf(updated as any),
    });
  } catch (error) {
    return next(error);
  }
};
