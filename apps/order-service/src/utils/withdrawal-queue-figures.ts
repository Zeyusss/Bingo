/**
 * The queue rows with each shop's figure attached. Pure, so it is testable without a
 * database: the read that produces the figures lives in shop-wallet-figures.ts, and this only
 * joins it onto the rows.
 *
 * A shop whose figures could not be read carries null, and the screen shows a dash: an admin
 * is about to send money, and a missing figure has to read as missing rather than as zero.
 */
export type ShopWalletFigures = {
  /** What the shop can be paid now, clamped at zero - the seller's own "available". */
  availableMinor: number;
  /**
   * What the shop owes: its debits, each netted against that order's own unreleased credit
   * first, plus a hold, less the credits the shop has already released, floored at zero. A
   * pending request lowers what can be asked for without being a debt, so it is not in this
   * figure, and the floor means it can never read as a balance under zero or as an
   * over-credit.
   */
  owedMinor: number;
  heldMinor: number;
  pendingRequestMinor: number;
  refundReservedMinor: number;
};

export const attachShopFigures = (
  rows: ReadonlyArray<Record<string, any>>,
  figuresByShop: ReadonlyMap<string, ShopWalletFigures | null>,
): Array<Record<string, any>> =>
  rows.map((row) => {
    const figures = figuresByShop.get(String(row.shopId)) ?? null;
    return {
      ...row,
      availableMinor: figures ? figures.availableMinor : null,
      owedMinor: figures ? figures.owedMinor : null,
    };
  });

/**
 * The queue rows with the destination they would pay: how old it is, the name on the account,
 * and whether that account has been checked.
 *
 * A destination added minutes before a request is the shape an account takeover takes, and the
 * admin releasing the money is the last person who can notice it. The age is that signal. The
 * holder name is what the admin compares against the seller's identity documents before the
 * account check can be recorded, and the verification state is what says whether it already
 * has been - the two facts that turn "verified" from a button into an assertion.
 *
 * Pure and given the rows it already fetched: the read that produces the destination lives in
 * the controller, batched by the distinct method ids on the page. A destination whose row is
 * gone carries null for all three, and the screen says nothing rather than inventing an age, a
 * name, or a state.
 */
export const attachDestinationFacts = (
  rows: ReadonlyArray<Record<string, any>>,
  methods: ReadonlyArray<{
    id: unknown;
    createdAt?: Date | string | null;
    holderName?: string | null;
    verifiedStatus?: string | null;
    payableAfter?: Date | string | null;
  }>,
): Array<Record<string, any>> => {
  const byId = new Map(methods.map((row) => [String(row.id), row]));
  // methodId is the key this join needs and nothing the browser needs: it is taken off the
  // row here, so the queue answers with the destination's facts and not with its id.
  return rows.map(({ methodId, ...row }) => {
    const method = byId.get(String(methodId));
    return {
      ...row,
      destinationAddedAt: method?.createdAt ?? null,
      holderName: method?.holderName ?? null,
      destinationVerifiedStatus: method?.verifiedStatus ?? null,
      // When the destination opens, or null when it has no hold at all (a row written before the
      // hold existed). Null is not "open now": the screen says nothing rather than inventing a date,
      // and the request route answers that question itself with the composer the seller reads.
      destinationOpensAt: method?.payableAfter ?? null,
    };
  });
};
