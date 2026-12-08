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
  /** How far the balance is under zero: the settled shortfall, as the seller sees it. */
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
 * The queue rows with the age of the destination they would pay.
 *
 * A destination added minutes before a request is the shape an account takeover takes, and the
 * admin releasing the money is the last person who can notice it. Pure and given the rows it
 * already fetched: the read that produces the dates lives in the controller, batched by the
 * distinct method ids on the page.
 *
 * A destination whose row is gone carries null, and the screen says nothing rather than
 * inventing an age.
 */
export const attachDestinationAge = (
  rows: ReadonlyArray<Record<string, any>>,
  methods: ReadonlyArray<{ id: unknown; createdAt?: Date | string | null }>,
): Array<Record<string, any>> => {
  const addedAt = new Map(methods.map((row) => [String(row.id), row.createdAt ?? null]));
  // methodId is the key this join needs and nothing the browser needs: it is taken off the
  // row here, so the queue answers with the age and not with the id of the destination.
  return rows.map(({ methodId, ...row }) => ({
    ...row,
    destinationAddedAt: addedAt.get(String(methodId)) ?? null,
  }));
};
