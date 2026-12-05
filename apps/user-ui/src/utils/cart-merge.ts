import { lineKeyOf } from "./variant-key";

// The cart load runs after the buyer is already on the site, so it can answer
// with a snapshot taken before a write the buyer just made. Replacing the local
// cart with that snapshot deleted the new line; taking the larger quantity for
// every line meant a local number the server had already lowered never came back
// down, so the buyer checked out against a cart the server prices differently.
//
// The rule is therefore: the server's number wins, except for a line with a write
// still in flight, where the local number is the newest thing anyone knows.

type CartLine = {
  id: string;
  variantKey?: string;
  selectedOptions?: { color?: string | null; size?: string | null } | null;
  quantity?: number;
};

/** The key the store uses for a line's pending writes: "<product id>::<variant>". */
export const pendingKeyOf = (line: CartLine): string => `${line.id}::${lineKeyOf(line)}`;

export const mergeCartLines = <T extends CartLine>(
  local: T[] | null | undefined,
  remote: T[] | null | undefined,
  pending: Set<string> = new Set(),
): T[] => {
  const merged: T[] = [];

  for (const line of remote || []) {
    const isPending = pending.has(pendingKeyOf(line));
    if (!isPending) {
      merged.push(line);
      continue;
    }
    const localLine = (local || []).find((candidate) => pendingKeyOf(candidate) === pendingKeyOf(line));
    // The store already wrote the buyer's newest number locally, in both
    // directions, so for a line with a write in flight that number is the intent
    // and the server's is the older one. Taking the larger of the two put back a
    // quantity the buyer had just lowered.
    merged.push({
      ...line,
      quantity: localLine?.quantity ?? line.quantity ?? 1,
    });
  }

  // A line the server did not send is kept only while a write for it is still in
  // flight. Otherwise the server has decided: it was removed, cleared with an
  // abandoned cart, or never accepted.
  for (const line of local || []) {
    const known = merged.some((candidate) => pendingKeyOf(candidate) === pendingKeyOf(line));
    if (!known && pending.has(pendingKeyOf(line))) merged.push(line);
  }

  return merged;
};

// The wishlist has no quantities, so the server's list is the answer plus any
// item the buyer hearted while the load was in flight, which the server's answer
// cannot contain yet.
export const mergeWishlist = <T extends { id: string }>(
  local: T[] | null | undefined,
  remote: T[] | null | undefined,
): T[] => {
  const merged = [...(remote || [])];
  for (const item of local || []) {
    if (!merged.some((known) => known.id === item.id)) merged.push(item);
  }
  return merged;
};
