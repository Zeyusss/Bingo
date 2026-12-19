import { RETIRED_DESTINATION_TYPES } from "@packages/utils/seller-payout-retired";
import { shopWalletFigures } from "./shop-wallet-figures";

/**
 * The shops that cannot withdraw at all, because every destination they have is on a rail we no
 * longer pay - or because they have saved none.
 *
 * The admin queue answers a different question: it lists and counts *requests* on a retired rail
 * (`withdrawals.ts`, the `rail=retired` filter and its count), so a seller who has already asked
 * for their money is visible twice over. What was invisible is the shop with a balance and no
 * request: the queue lists requests, the count counts requests, and no read selected a shop by
 * its destination. On the seller's own page that shop has a banner; admin-side it had no row, no
 * count and no item.
 *
 * The selector is the block, not a preference. `seller_payout_methods.isDefault` is a declared
 * default that nothing routes money on - the schema says so, and there is no reader of the field
 * in the tree - so a shop whose default is retired but which holds a live second destination is
 * not stuck, and selecting on the default would list it anyway. A shop is here when it has **no**
 * live destination outside the retired rails, which is the fact that leaves it with nothing to
 * withdraw to.
 *
 * "Live" is decided in JavaScript, not in the where clause, and that is not a style choice.
 * `archivedAt` is an optional column: nothing writes `null` to it - the archive route writes a
 * date and the create site writes nothing - so every live row carries the field **absent**, and
 * Prisma on Mongo does not match `{ archivedAt: null }` against an absent field
 * (`packages/libs/mongo/unset.ts`). A where clause here would have returned nothing, made every
 * shop in the tree a candidate, and told an admin to fix sellers who were never stuck. The
 * seller's own destinations list reads its rows and drops the archived ones for the same reason
 * (`payout-destinations.ts:61-65`); this follows it.
 *
 * Two states, because they are fixed differently: a shop whose destinations are all retired adds
 * a new one, and a shop with none saved adds its first. The row carries which, so the screen does
 * not have to guess from a count.
 *
 * The balance is the same `shopWalletFigures` the queue reads, one shop at a time, so this screen
 * and the seller's own cannot disagree about what a shop holds. A shop with nothing available is
 * not stuck: there is no money waiting on the rail. A figure that could not be read is kept with
 * `availableMinor: null` rather than dropped - dropping it would hide exactly the shop nobody can
 * see, and printing it as zero would claim a figure nobody read.
 */
export type ShopWithoutALiveDestinationRow = {
  shopId: string;
  shopName: string;
  sellerId: string;
  /** What the shop can withdraw now, or null when the figures could not be read. */
  availableMinor: number | null;
  /** Which of the two states: every saved destination is retired, or none is saved. */
  state: "all_retired" | "none_saved";
  /** How many saved destinations the shop has, so "every one" is a countable claim. */
  destinationCount: number;
  /** Whether the destination the seller marked as default is one of the retired ones. */
  defaultRetired: boolean;
};

export type ShopsWithoutALiveDestinationRead = {
  rows: ShopWithoutALiveDestinationRow[];
  /** Over the whole selection, not the page: the count has to be able to say "there are three". */
  count: number;
  limit: number;
  hasMore: boolean;
};

const READ_BATCH = 8;

const figuresFor = async (
  shopIds: string[],
  figures: (shopId: string) => Promise<{ availableMinor: number }>,
): Promise<Map<string, number | null>> => {
  const out = new Map<string, number | null>();
  // Eight at a time rather than all of them at once, the same rule the queue follows: this page
  // has nobody waiting on it, and opening every ledger and its holds simultaneously to save a
  // second of wall clock is how one screen becomes everyone's load.
  for (let start = 0; start < shopIds.length; start += READ_BATCH) {
    await Promise.all(
      shopIds.slice(start, start + READ_BATCH).map(async (shopId) => {
        try {
          const read = await figures(shopId);
          out.set(shopId, Math.max(0, Math.round(Number(read?.availableMinor ?? 0))));
        } catch (error) {
          // Kept, not dropped: a shop whose balance could not be read may well be holding money,
          // and this list exists for the shops nobody can see.
          console.error("shops without a live destination: shop figures unread", shopId, error);
          out.set(shopId, null);
        }
      }),
    );
  }
  return out;
};

type DestinationRow = {
  shopId?: string | null;
  type?: string | null;
  isDefault?: boolean | null;
  archivedAt?: unknown;
};

export const shopsWithoutALiveDestination = async (
  db: any,
  options: {
    limit?: number;
    figures?: (shopId: string) => Promise<{ availableMinor: number }>;
  } = {},
): Promise<ShopsWithoutALiveDestinationRead> => {
  const limit = Math.max(1, Math.min(100, Math.round(Number(options.limit ?? 50))));
  const figures = options.figures ?? ((shopId: string) => shopWalletFigures(shopId));

  // Every destination row, archived ones included, so the filter below can be the one the tree
  // has measured: a row is live when it carries no archive stamp at all.
  const allRows: DestinationRow[] = (await db.seller_payout_methods.findMany({
    select: { shopId: true, type: true, isDefault: true, archivedAt: true },
  })) ?? [];
  const liveRows = allRows.filter((row) => !row?.archivedAt);
  const live = new Set<string>(
    liveRows
      .filter((row) => !(RETIRED_DESTINATION_TYPES as readonly string[]).includes(String(row?.type ?? "")))
      .map((row) => String(row?.shopId ?? ""))
      .filter(Boolean),
  );
  const savedByShop = new Map<string, DestinationRow[]>();
  for (const row of liveRows) {
    const shopId = String(row?.shopId ?? "");
    if (!shopId) continue;
    if (!savedByShop.has(shopId)) savedByShop.set(shopId, []);
    savedByShop.get(shopId)!.push(row);
  }

  // A shop is reachable when it holds at least one live destination that is not on a retired rail.
  // The complement is the selection, and it is taken over the shops rather than the rows because
  // a shop with no destination rows at all has to be in it too.
  // Every shop, deleted ones included, and the deleted ones dropped here for the same reason the
  // archive filter above is here: `isDeleted` is an optional Boolean, so `{ isDeleted: false }`
  // matches no row that never carried it - which is almost every shop - and a where clause would
  // have hidden them instead of the deleted ones.
  const shops = await db.shops.findMany({
    select: { id: true, name: true, sellerId: true, isDeleted: true },
  });
  const candidates = (shops ?? [])
    .filter((shop: any) => !shop?.isDeleted)
    .filter((shop: any) => !live.has(String(shop?.id ?? "")));
  if (candidates.length === 0) return { rows: [], count: 0, limit, hasMore: false };

  const balances = await figuresFor(
    candidates.map((shop: any) => String(shop.id)),
    figures,
  );
  const rows: ShopWithoutALiveDestinationRow[] = [];
  for (const shop of candidates) {
    const shopId = String(shop.id);
    const availableMinor = balances.get(shopId) ?? null;
    // Nothing to withdraw is not stuck. A figure that could not be read is not nothing.
    if (availableMinor !== null && availableMinor <= 0) continue;
    const savedRows = savedByShop.get(shopId) ?? [];
    // Every saved row here is on a retired rail by construction - a live one would have put the
    // shop in `live` - so the default fact is just whether one of them carries the flag.
    rows.push({
      shopId,
      shopName: String(shop.name ?? ""),
      sellerId: String(shop.sellerId ?? ""),
      availableMinor,
      state: savedRows.length === 0 ? "none_saved" : "all_retired",
      destinationCount: savedRows.length,
      defaultRetired: savedRows.some((row) => row.isDefault === true),
    });
  }

  // The biggest balance first, because that is the money most worth freeing; a shop whose figure
  // could not be read sorts last rather than being ordered as if it held nothing.
  rows.sort((a, b) => {
    if (a.availableMinor === null && b.availableMinor === null) return a.shopName.localeCompare(b.shopName);
    if (a.availableMinor === null) return 1;
    if (b.availableMinor === null) return -1;
    if (b.availableMinor !== a.availableMinor) return b.availableMinor - a.availableMinor;
    return a.shopName.localeCompare(b.shopName);
  });

  return {
    rows: rows.slice(0, limit),
    count: rows.length,
    limit,
    hasMore: rows.length > limit,
  };
};
