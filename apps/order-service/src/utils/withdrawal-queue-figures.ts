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
