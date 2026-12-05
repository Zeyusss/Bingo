import { lineKeyOf } from "./variant-key";

// The cart load runs after the buyer is already on the site, so it can answer
// with a snapshot taken before something the buyer just added. Replacing the
// local cart with that snapshot deleted the new line. Merge instead: a line the
// server does not know about is kept, and a line it does know keeps the larger
// quantity, so a late answer never removes or reduces what the buyer added.

type CartLine = {
  id: string;
  variantKey?: string;
  selectedOptions?: { color?: string | null; size?: string | null } | null;
  quantity?: number;
};

const keyOf = (line: CartLine): string => `${line.id}|${lineKeyOf(line)}`;

export const mergeCartLines = (
  local: CartLine[] | null | undefined,
  remote: CartLine[] | null | undefined,
): CartLine[] => {
  const merged: CartLine[] = [...(remote || [])];

  for (const line of local || []) {
    const at = merged.findIndex((known) => keyOf(known) === keyOf(line));
    if (at === -1) {
      merged.push(line);
      continue;
    }
    const known = merged[at];
    merged[at] = { ...known, quantity: Math.max(known.quantity ?? 1, line.quantity ?? 1) };
  }

  return merged;
};

// Same idea for the wishlist, which has no quantities: keep every product the
// server sent and add the ones it did not.
export const mergeWishlist = (
  local: Array<{ id: string }> | null | undefined,
  remote: Array<{ id: string }> | null | undefined,
): Array<{ id: string }> => {
  const merged = [...(remote || [])];
  for (const item of local || []) {
    if (!merged.some((known) => known.id === item.id)) merged.push(item);
  }
  return merged;
};
