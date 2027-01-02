import prisma from "@packages/libs/prisma";
import { MARKETPLACE_TIME_ZONE, startOfBusinessMonthIn, startOfDayIn } from "@packages/utils/day-window";
import { WALLET_CAP_MINOR, isWalletIssuer, WITHDRAWAL_STATUSES, type WithdrawalStatus } from "@packages/utils/seller-withdrawal";
import { rowAmountMinor } from "@packages/utils/seller-ledger";

/**
 * The statuses that hold a cap from the day the seller asked for the money, matched on
 * requestedAt.
 *
 * Not the same set as COUNTED_TOWARD_CAPS, and it must not become the same set. That one
 * answers "how much of this shop's balance is money already spoken for", and it is read as
 * that in six places (withdrawal-decide, shop-wallet-figures, withdrawal-commit, cases, the
 * request route and wallet.ts). A paid payout has already left the ledger, so adding "paid"
 * there subtracts the same money twice from the shop's available balance.
 *
 * This set answers a different question - "how much has this recipient's number taken" - and
 * the cap is the rail's, counted from the day the request started holding it: a pending
 * request asked for at 23:50 and approved at 00:10 belongs to the day the seller made it.
 */
export const CAP_COUNTS_ON_REQUESTED_AT: Record<WithdrawalStatus, boolean> = {
  pending: true,
  approved: true,
  declined: false,
  cancelled: false,
  paid: false,
  failed: false,
};

export const OPEN_CAP_STATUSES: readonly WithdrawalStatus[] = WITHDRAWAL_STATUSES.filter(
  (status) => CAP_COUNTS_ON_REQUESTED_AT[status],
);

/**
 * The statuses that hold a cap from the day the money moved, matched on settledAt.
 *
 * One set per clock, because one flat set cannot say which time field its members are counted
 * on: the query needs a different window for each, and a set that named "paid" beside "pending"
 * would leave the reader to guess which clock it used. The two sets are read by the two arms of
 * the query below and nothing beside them hardcodes a status string, so adding a status here
 * changes what is summed.
 *
 * "paid" is here and was not, and that was a dead end one status narrower than the one this
 * check exists to close: a seller pays a 60,000 payout at noon, the sum dropped by 60,000, the
 * remainder rose again, the route accepted the next request and the rail refused it at send.
 * A settled payout is money the rail has already counted today.
 *
 * "failed" is deliberately not here. A failed send is an attempt the rail refused, and nothing
 * in this repository says whether the rail counts attempts or only successful sends; the only
 * "attempts" in the tree are the payout-default-guard's optimistic-write retry loop, which is
 * ours. Counting it would refuse a seller money the rail would pay; leaving it out risks one
 * refused send. It stays out until a provider integration or its documentation says which, and
 * the assumption is recorded here rather than in a guess.
 */
export const CAP_COUNTS_ON_SETTLED_AT: Record<WithdrawalStatus, boolean> = {
  pending: false,
  approved: false,
  declined: false,
  cancelled: false,
  paid: true,
  // Deliberately not counted, and the one value here that is a judgement rather than a fact:
  // nothing in this repository says whether the rail counts an attempt it refused. Counting it
  // would refuse a seller money the rail would pay; leaving it out risks one refused send. It
  // stays out until a provider integration or its documentation says which.
  failed: false,
};

export const SETTLED_CAP_STATUSES: readonly WithdrawalStatus[] = WITHDRAWAL_STATUSES.filter(
  (status) => CAP_COUNTS_ON_SETTLED_AT[status],
);

/**
 * Every payout one SHOP has already spent against one recipient's caps since a moment.
 *
 * The caps are the shop's, counted against the destination it pays to. Zeyad's decision of 1 January:
 * a cap that one shop's payouts consume for another shop is a limit on the marketplace, not on a
 * seller - and it is the wrong shape besides, because two shops paying out to one bank account are
 * two sellers with two balances and two records. Etsy's own rules key every limit to the payment
 * account, which is one per shop, and say in as many words that several shops may share one bank
 * account; nothing there links two shops because they share one.
 *
 * So the sum is keyed by the identifier hash the request row keeps AND the shop, and it is the same
 * sum the request route refuses on and the same one the withdrawals page needs to state a ceiling it
 * can keep.
 *
 * The window starts at Cairo midnight rather than UTC's: the rail counts the recipient's day,
 * and a UTC boundary at 03:00 Cairo lets a seller straddle the day the rail counts on. The
 * arithmetic is packages/utils/day-window.ts - row 418's, written for the dashboards' "today" -
 * rather than a second copy of it here.
 *
 * Two clocks, one window, and the difference matters. A request that has not paid yet is
 * counted from the day it was asked for, because that is when it started holding the cap: a
 * pending request asked for at 23:50 and approved at 00:10 belongs to the day the seller made
 * it. A paid one is counted from the day it settled, because that is the day the rail's own
 * counter moved: a payout asked for yesterday and paid at 09:00 today has taken today's room
 * at the rail, whatever the request row says about yesterday. Both arms are in the same
 * window, so a row cannot be counted in a day it did not consume.
 *
 * Pending and approved keep their status filter as well as their clock, so an approval that
 * becomes paid moves from one arm to the other rather than counting twice.
 */
/**
 * The two identifiers a cap is counted on, branded so one cannot be read for the other.
 *
 * Both are strings at runtime, and naming the fields bought visibility rather than impossibility: the
 * money lane measured the rest on `845e3829` by swapping them at the withdrawals call site -
 * `{ shopId: hash, methodIdentifierHash: shopId }` - and the apps typecheck came back clean, no error
 * in a changed file. What the swap costs is the sum: the destination hash goes into the shop slot,
 * matches no row, the committed figure reads zero, and the cap refuses nothing while the screen
 * offers the full ceiling.
 *
 * A brand rather than a case at each call site, because two cases pin two callers and the third
 * caller is the one nobody has written yet. `unique symbol` rather than a string literal type, for
 * the reason `order-refund-record.ts` gives: the symbol is not exported, so a caller cannot write the
 * brand by hand and a value from anywhere else has to be cast to become one.
 *
 * What the pair does, and what it does not. It makes the natural swap a compile error: two values
 * that are already minted, in the wrong slots - the shape a call site actually had. It does not stop a
 * caller who mints a hash as a shop id on purpose, and this file will not claim it does. The hash mint
 * is narrow because a destination row is what the hash comes from, and a string is not one. A shop id
 * has no row of its own in the two call sites, so the shop mint takes a shop-shaped value instead:
 * `{ id }`, which is what the query returns. That closes the reproduction the reviewer ran - a hash
 * string has no `.id`, so `capShopIdOf(String(row.identifierHash))` does not compile - but a caller
 * determined to lie can still write `capShopIdOf({ id: <hash> })`. The difference is that the lie is
 * now an object claiming to be a shop row rather than a cast, and there is no honest caller that
 * needs it.
 */
declare const capShopIdBrand: unique symbol;
declare const capMethodHashBrand: unique symbol;

/** The shop a cap is counted for. */
export type CapShopId = string & { readonly [capShopIdBrand]: "a shop id" };

/** The `identifierHash` of the destination a cap is counted for. */
export type CapMethodIdentifierHash = string & { readonly [capMethodHashBrand]: "a destination's identifierHash" };

/**
 * A shop id, minted from the shop row it was read from - `{ id }`, which is what the query selects.
 *
 * Takes the row rather than a string so that a destination hash, which is a string, has no way in:
 * the reproduction that made this cut necessary was `capShopIdOf(String(row.identifierHash))`, and
 * that does not compile against this signature. A caller with a shop id and no row has to fetch the
 * row, which is one read on a path that has already read it.
 */
export const capShopIdOf = (shop: { id: unknown }): CapShopId => String(shop.id) as CapShopId;

/**
 * The hash of the destination a payout goes to, read off the row that holds it.
 *
 * Takes the row rather than a string on purpose: the hash and the shop id are the two values this sum
 * filters on, and a mint that accepted a bare string would let a caller brand a shop id as a hash and
 * put the swap back inside a function call. The row is what both call sites already have, and the
 * value is `String(...)` of its `identifierHash` exactly as they built it before.
 */
export const capMethodHashOf = (destination: { identifierHash?: unknown }): CapMethodIdentifierHash =>
  String(destination.identifierHash) as CapMethodIdentifierHash;

/**
 * What this shop has already sent to one recipient inside the window, which is the figure the cap
 * is refused on.
 *
 * The where is pinned by a case: the shop id sits in the shop slot and the destination hash in the
 * hash slot, and swapping the two inside the query reds it. What a where cannot pin is its caller, so
 * the two identifiers are branded above and reach this function only through the two mints. A caller
 * that swaps two already-minted values is a compile error, at both of today's sites and at the third
 * one nobody has written yet; the mints' own limit is stated there rather than here. Two
 * `@ts-expect-error` cases in pending-request-figures hold both arms - the swap, and the deliberate
 * mint of a hash as a shop id - so widening either field back to `string`, or widening the shop mint
 * back to a string, reds the spec typecheck.
 */
export const sumCountedTowardCaps = async (
  input: { shopId: CapShopId; methodIdentifierHash: CapMethodIdentifierHash },
  since: Date,
  client: any = prisma,
): Promise<number> => {
  const rows = await client.withdrawal_requests.findMany({
    where: {
      // The shop as well as the destination. Without it a shop paying out to a wallet every shop in
      // the marketplace uses is capped by their payouts, and its own screen offers a ceiling the
      // route then refuses - a limit on the marketplace presented as a limit on the seller.
      shopId: input.shopId,
      methodIdentifierHash: input.methodIdentifierHash,
      OR: [
        { status: { in: [...OPEN_CAP_STATUSES] }, requestedAt: { gte: since } },
        { status: { in: [...SETTLED_CAP_STATUSES] }, settledAt: { gte: since } },
      ],
    },
    select: { amountMinor: true },
  });
  // The rail's own counter: a row read as zero understates what has already been sent against the
  // cap, and the cap is what the next request is refused on.
  return rows.reduce((total: number, row: any) => total + rowAmountMinor(row.amountMinor, "sumCountedTowardCaps"), 0);
};

/** The two sums the wallet caps are checked against, for one shop and one recipient. */
export const capsCommittedFor = async (
  input: { shopId: CapShopId; methodIdentifierHash: CapMethodIdentifierHash },
  now: Date = new Date(),
  client: any = prisma,
): Promise<{ sentTodayMinor: number; sentThisMonthMinor: number }> => ({
  sentTodayMinor: await sumCountedTowardCaps(
    { shopId: input.shopId, methodIdentifierHash: input.methodIdentifierHash },
    startOfDayIn(MARKETPLACE_TIME_ZONE, now),
    client,
  ),
  sentThisMonthMinor: await sumCountedTowardCaps(
    { shopId: input.shopId, methodIdentifierHash: input.methodIdentifierHash },
    startOfBusinessMonthIn(MARKETPLACE_TIME_ZONE, now),
    client,
  ),
});

/**
 * What is left of the caps, which is the only part of that sum a seller's screen needs.
 *
 * The committed figure is this shop's: it says how much the seller has sent to this number today,
 * which is the number their own ceiling is computed from. The endpoint sends the remainder and the
 * raw figure stays on the server. A
 * rail with no caps gets nulls rather than the full caps, because "you can send 60,000" on a
 * bank transfer is a limit that does not exist.
 */
export const remainingCapsOf = (
  issuer: unknown,
  committed: { sentTodayMinor: number; sentThisMonthMinor: number },
): { remainingTodayMinor: number | null; remainingThisMonthMinor: number | null } => {
  if (!isWalletIssuer(String(issuer ?? ""))) {
    return { remainingTodayMinor: null, remainingThisMonthMinor: null };
  }
  return {
    remainingTodayMinor: Math.max(0, WALLET_CAP_MINOR.perDay - committed.sentTodayMinor),
    remainingThisMonthMinor: Math.max(0, WALLET_CAP_MINOR.perMonth - committed.sentThisMonthMinor),
  };
};
