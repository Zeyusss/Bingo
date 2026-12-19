"use client";
import React from "react";
import { useQuery } from "@tanstack/react-query";
import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";
import { formatEgp } from "@packages/utils/currency";
import { readStateIsStale, readStateOf } from "@packages/utils/query-read-state";

/**
 * The shops that cannot withdraw at all, because every destination they saved is on a rail we no
 * longer pay - or because they saved none.
 *
 * The queue above this block lists requests, and a shop with a balance and no request is not a
 * row on it: it had a banner on the seller's own page and nothing at all admin-side. This is the
 * other half, on the page an admin opens when they are about to send money.
 *
 * It says nothing when the selection is empty. A block that reports zero is a block that trains
 * people to ignore it, and "no shop is stuck" is not a fact an admin has to act on.
 *
 * Two sentences, because they are two states: a shop whose destinations are all retired adds a
 * new one, and a shop with none saved adds its first. Merging them would tell an admin to check
 * something that is not there.
 */
type ShopRow = {
  shopId: string;
  shopName: string;
  sellerId: string;
  availableMinor: number | null;
  state: "all_retired" | "none_saved";
  destinationCount: number;
  defaultRetired: boolean;
};

const shopSentence = (shop: ShopRow, railLabels: string): string =>
  shop.state === "none_saved"
    ? `${shop.shopName} has no payout destination saved. The money cannot be withdrawn until they add one.`
    : shop.destinationCount === 1
      ? `${shop.shopName} has one payout destination, on ${railLabels}, which we no longer pay. The money cannot be withdrawn until they add another.`
      : `${shop.shopName} has ${shop.destinationCount} payout destinations, every one on ${railLabels}, which we no longer pay. The money cannot be withdrawn until they add another.`;

export default function ShopsWithoutALiveDestination({ railLabels }: { railLabels: string }) {
  const read = useQuery({
    queryKey: ["admin-shops-without-a-live-destination"],
    queryFn: async () => (await axiosInstance.get("/order/api/admin/shops-without-a-live-destination")).data,
  });

  const shops: ShopRow[] = Array.isArray(read.data?.shops) ? read.data.shops : [];
  const count = Math.max(0, Math.round(Number(read.data?.count ?? 0)));
  const state = readStateOf(
    {
      isPending: read.isPending,
      isLoading: read.isLoading,
      isError: read.isError,
      fetchStatus: read.fetchStatus,
      data: read.data,
    },
    (payload: any) => Array.isArray(payload?.shops) && payload.shops.length === 0 && Number(payload?.count ?? 0) === 0,
  );
  const isStale = readStateIsStale({ data: read.data, fetchStatus: read.fetchStatus });

  // A read that failed says so in one line. Silence would hide exactly the population this block
  // exists to show, and "no shop is stuck" is a claim a failed read has not earned - the same
  // distinction the queue above makes between an empty list and an unread one.
  if (state === "failed") {
    return (
      <p
        role="status"
        className="mt-6 rounded-xl border border-gray-300 bg-gray-50 px-4 py-3 text-sm text-gray-700"
      >
        The shops that cannot withdraw could not be read, so this page cannot say whether any
        exists.
      </p>
    );
  }
  // Nothing to say: the read answered and there is no shop in the selection. A read still in
  // flight says nothing either - this block is an addition to a page that works without it, and a
  // spinner over a queue that is already reporting its own state is noise.
  if (state === "empty" || shops.length === 0) return null;

  const figuresAsOf = read.data?.figuresAsOf ? new Date(read.data.figuresAsOf) : null;
  const figuresAsOfLabel = figuresAsOf
    ? figuresAsOf.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })
    : null;

  return (
    <div
      role="status"
      className="mt-6 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900"
    >
      <p className="font-medium">
        {count === 1
          ? "One shop holds money it cannot withdraw: it has no destination we can pay."
          : `${count} shops hold money they cannot withdraw: none has a destination we can pay.`}
      </p>
      <ul className="mt-2 space-y-2">
        {shops.map((shop) => (
          <li key={shop.shopId} className="rounded-lg border border-amber-200 bg-white/60 px-3 py-2">
            <p>{shopSentence(shop, railLabels)}</p>
            <p className="mt-1 text-xs text-amber-800">
              {shop.availableMinor === null
                ? "What the shop can withdraw could not be read."
                : `${formatEgp(shop.availableMinor / 100)} can be withdrawn once a destination is added.`}
              {/* The default is a detail, not the selection: it is shown where it is true and
                  says nothing where it is not, because the list is about shops that cannot be
                  paid, not about shops whose preference points at a dead rail. */}
              {shop.defaultRetired ? " Their default destination is one of the retired ones." : null}
            </p>
          </li>
        ))}
      </ul>
      <p className="mt-2 text-xs text-amber-800">
        {/* The count is over the whole selection, so it can say "three" when none of the three is
            in the rows above. Saying so is the difference between a list that is complete and a
            list nobody can tell was cut. */}
        {read.data?.hasMore === true
          ? `Showing ${shops.length} of ${count}. The rest are not on this page.`
          : null}
        {figuresAsOfLabel
          ? `${read.data?.hasMore === true ? " " : ""}Balances read at ${figuresAsOfLabel}${isStale ? ", and this read has not refreshed since" : ""}.`
          : null}
      </p>
    </div>
  );
}
