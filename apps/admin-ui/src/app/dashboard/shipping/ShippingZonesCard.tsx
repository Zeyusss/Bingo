"use client";
import React, { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import axiosInstance from "apps/admin-ui/src/utils/axiosInstance";
import { useAdminStepUp, withStepUp } from "apps/admin-ui/src/utils/adminStepUp";
import { readStateIsWaiting, readStateOf } from "@packages/utils/query-read-state";
import { Button, Input } from "packages/ui";

// Delivery, read and priced here.
//
// **The count is on the card, not behind a click.** A checkout refuses a destination it cannot price,
// so an unpriced zone is a wall a buyer hits and nobody sees. A count somebody has to ask for is a
// count nobody asks for, which is why this reads on load and leads with the number.
//
// **Unpriced and free are different states and must not look alike.** `null` is "nobody has decided",
// and it refuses orders. `0` is "we ship this zone free", and it is a decision. A card that rendered
// both as an empty box would let an admin believe they had priced a zone they had not.
//
// The three lists below are three different fixes: a zone with no price, a governorate no zone prices,
// and the directed pairs the carrier's table has no row for - which are the only pairs allowed to
// reach the fallback, and the fallback is the one figure nobody chose. A governorate two zones price
// is not a list: it is a fault in the table, and it arrives in `problems` in the words the write path
// refuses it with.
type Zone = { key: string; name: string; priceMinor: number | null };
type Pair = { from: number; to: number };
type Audit = {
  unpricedZoneCount: number;
  /** How many zone rows exist at all: zero is "nothing created yet", which is its own state. */
  zoneCount: number;
  unpricedZones: Zone[];
  unzonedGovernorates: Array<{ id: number; name: string; nameAr: string }>;
  missingPairs: Pair[];
  seededDefaultParcelsDays: number;
  overrides: Array<{ from: number; to: number; days: number; inTable: boolean }>;
  problems: string[];
};

const asEgp = (minor: number) => `${(Math.round(minor) / 100).toFixed(2)} EGP`;

const ZoneRow: React.FC<{ zone: Zone; onSaved: () => void }> = ({ zone, onSaved }) => {
  const stepUp = useAdminStepUp();
  // A price that is not a number is "nobody has decided", not a figure: the payload used to omit the
  // field for an unpriced zone, and `undefined === null` is false, so the row took the priced branch
  // and printed "NaN EGP" with the input showing "undefined".
  const priced = typeof zone.priceMinor === "number";
  const [draft, setDraft] = useState(priced ? String(zone.priceMinor) : "");
  const save = useMutation({
    mutationFn: async (value: string) =>
      withStepUp(stepUp.ensure, () =>
        // A blank box is `null`, which unprices the zone; "0" is a decision to ship it free. The
        // route reads the difference and this sends it as typed.
        axiosInstance.patch(`/admin/api/shipping-zones/${zone.key}/price`, {
          priceMinor: value.trim() === "" ? null : value,
        }),
      ),
    onSuccess: () => onSaved(),
  });

  return (
    <div className="flex items-center justify-between gap-3 border-b border-gray-800 py-2">
      <div>
        <div className="text-sm text-white">{zone.name}</div>
        <div className="text-xs text-gray-400">
          {priced ? asEgp(zone.priceMinor as number) : "No price set - orders to this zone are refused"}
        </div>
      </div>
      <div className="flex items-center gap-2">
        <Input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="piastres"
          className="w-28"
          aria-label={`Price for ${zone.name} in piastres`}
        />
        <Button onClick={() => save.mutate(draft)} disabled={save.isPending}>
          {save.isPending ? "Saving" : "Save"}
        </Button>
      </div>
    </div>
  );
};

/**
 * One directed pair's own promise, for the pairs the carrier publishes no time for.
 *
 * The figure these pairs fall back to is the seed - the one number in the table nobody chose - so
 * this is the control that lets a person replace it with a decision. A blank box removes the
 * override and puts the pair back on the carrier's figure, which is why the removal path sends
 * `null` rather than zero: zero days is not a promise, it is a missing value spelled as one.
 */
const OverrideRow: React.FC<{
  from: number;
  to: number;
  override?: { days: number };
  seeded: number;
  onSaved: () => void;
}> = ({ from, to, override, seeded, onSaved }) => {
  const stepUp = useAdminStepUp();
  const [draft, setDraft] = useState(override ? String(override.days) : "");
  const [reason, setReason] = useState("");
  const save = useMutation({
    mutationFn: async (value: string) =>
      withStepUp(stepUp.ensure, () =>
        axiosInstance.put(`/admin/api/shipping-pair-overrides`, {
          fromGovernorateId: from,
          toGovernorateId: to,
          days: value.trim() === "" ? null : value,
          // The route refuses a figure with no reason behind it: a number a person chose for one
          // direction is the kind of thing a later reader needs the why of.
          reason: reason.trim(),
        }),
      ),
    onSuccess: () => onSaved(),
  });
  const removing = draft.trim() === "";
  const saveable = removing || reason.trim().length >= 3;

  return (
    <li className="flex flex-wrap items-center justify-between gap-2 border-b border-gray-800 py-2">
      <div className="text-xs text-gray-300">
        {from} to {to}:{" "}
        {override ? `${override.days} days (set here)` : `${seeded} days (the seed)`}
      </div>
      <div className="flex items-center gap-2">
        <Input
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder="days"
          className="w-20"
          aria-label={`Days from ${from} to ${to}`}
        />
        <Input
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          placeholder="why"
          className="w-40"
          aria-label={`Why the promise from ${from} to ${to} changes`}
        />
        <Button onClick={() => save.mutate(draft)} disabled={save.isPending || !saveable}>
          {save.isPending ? "Saving" : removing ? "Clear" : "Save"}
        </Button>
      </div>
    </li>
  );
};

// What the screen says about the table, in the four states it can be in. The first one is the one
// that lied: with no rows at all the card printed "every zone has a price" above 27 governorates
// each saying a checkout to it cannot be priced - and both sentences cannot be true.
const headline = (table: Audit): string => {
  if (table.zoneCount === 0) {
    return "No zone rows yet, so every checkout is refused. Create the rows below, then set a price for each zone.";
  }
  if (table.unpricedZoneCount > 0) {
    const zones = table.unpricedZoneCount === 1 ? "zone" : "zones";
    return `${table.unpricedZoneCount} ${zones} with no price. A checkout to ${table.unpricedZoneCount === 1 ? "it" : "them"} is refused before anything is charged.`;
  }
  if (table.unzonedGovernorates.length > 0) {
    const places = table.unzonedGovernorates.length === 1 ? "governorate is" : "governorates are";
    return `Every zone has a price, but ${table.unzonedGovernorates.length} ${places} in no zone, so a checkout there cannot be priced at all.`;
  }
  return "Every zone has a price, so no destination is refused for want of one.";
};

export const ShippingZonesCard: React.FC = () => {
  const queryClient = useQueryClient();
  // The query object is kept rather than destructured: an empty list has to be able to say whether it
  // is empty or simply not read yet, and that is a fact about the read rather than about the array.
  const audit = useQuery<Audit>({
    queryKey: ["shipping-zone-audit"],
    // No retry: this card prints its own failure in place, and a retrying read keeps `isLoading`
    // true over a request that has already failed.
    retry: 0,
    queryFn: async () => {
      const res = await axiosInstance.get("/admin/api/shipping-zones/audit", {
        requestOptions: { quiet: true, retries: 0 },
      });
      return res.data;
    },
  });
  const { data, isLoading, error } = audit;
  // Empty in the guard's own sense: the read answered, and what it answered is that the table has no
  // rows at all, so there is nothing to price and everything to create. That is the state the create
  // control belongs to, and it used to be spelled "no unpriced zones and no unzoned governorates" -
  // which a fresh database can never satisfy, because it has no rows AND all 27 governorates
  // unzoned, so the one control that gets an admin from empty to priced never appeared. A read that
  // has not answered must not wear that sentence either: a paused table has zones nobody has looked
  // at yet.
  const readState = readStateOf(audit, (payload) => {
    const table = payload as Audit;
    return table.zoneCount === 0;
  });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["shipping-zone-audit"] });

  // The prompt is reached during render, like the two rows that work (`:41` and `:98`), not from
  // inside the mutation. `useAdminStepUp` is `useContext`, and a hook called from a callback runs with
  // no dispatcher: it throws inside `mutationFn`, react-query swallows it because there is no onError,
  // and the button answers nothing at all - no request, no dialog, no error. That is the shape a
  // verifier found by clicking it on a running stack.
  const stepUp = useAdminStepUp();
  const seed = useMutation({
    mutationFn: async () =>
      withStepUp(stepUp.ensure, () => axiosInstance.post("/admin/api/shipping-zones/seed", {})),
    onSuccess: () => refresh(),
  });

  if (isLoading) return <div className="text-sm text-gray-400">Reading the delivery table...</div>;
  // A read that has not answered is not a failed one: saying the table could not be read would put a
  // fault in front of an administrator over a connection that is simply paused.
  if (!data && readStateIsWaiting(readState))
    return (
      <div className="text-sm text-gray-400">
        The delivery table has not been read yet. It will load when the connection is back.
      </div>
    );
  if (error || !data)
    return (
      <div className="rounded border border-red-900 bg-red-950/40 p-4 text-sm text-red-200">
        The delivery table could not be read. Nothing here is known to be priced.
      </div>
    );

  return (
    <div className="rounded border border-gray-800 bg-gray-950 p-5">
      <h2 className="text-lg font-semibold text-white">Delivery</h2>
      <p className="mt-1 text-sm text-gray-400">{headline(data)}</p>

      {data.problems.length > 0 && (
        <ul className="mt-3 space-y-1 rounded border border-amber-800 bg-amber-950/30 p-3 text-xs text-amber-200">
          {data.problems.map((problem) => (
            <li key={problem}>{problem}</li>
          ))}
        </ul>
      )}

      <div className="mt-4">
        {readState === "empty" && (
          <Button onClick={() => seed.mutate()} disabled={seed.isPending}>
            {seed.isPending ? "Creating zones" : "Create the zone rows"}
          </Button>
        )}
        {/* The failure half. The mutation had no onError and the card had no branch for it, so a
            refused or failed seed left the button reading "Create the zone rows" and nothing else -
            the administrator clicks again and learns nothing. */}
        {seed.isError && (
          <p className="mt-2 text-xs text-red-300">
            The zone rows were not created.{" "}
            {seed.error instanceof Error && seed.error.message
              ? seed.error.message
              : "The request did not answer."}{" "}
            Try again.
          </p>
        )}
        {data.unpricedZones.map((zone) => (
          <ZoneRow key={zone.key} zone={zone} onSaved={refresh} />
        ))}
      </div>

      {data.unzonedGovernorates.length > 0 && (
        <div className="mt-4">
          <h3 className="text-sm font-medium text-white">Governorates no zone prices</h3>
          <p className="text-xs text-gray-400">
            A checkout to any of these cannot be priced at all. Put it in a zone.
          </p>
          <div className="mt-1 flex flex-wrap gap-2">
            {data.unzonedGovernorates.map((governorate) => (
              <span key={governorate.id} className="rounded bg-gray-800 px-2 py-1 text-xs text-gray-200">
                {governorate.name}
              </span>
            ))}
          </div>
        </div>
      )}

      <div className="mt-4">
        <h3 className="text-sm font-medium text-white">
          The {data.missingPairs.length} pairs the carrier publishes no time for
        </h3>
        <p className="text-xs text-gray-400">
          These are the only pairs that fall back to {data.seededDefaultParcelsDays} days - the one
          figure in the system nobody chose. An override here replaces it for that direction.
        </p>
        <ul className="mt-1 space-y-1 text-xs text-gray-300">
          {data.missingPairs.map((pair) => (
            <OverrideRow
              key={`${pair.from}->${pair.to}`}
              from={pair.from}
              to={pair.to}
              override={data.overrides.find((o) => o.from === pair.from && o.to === pair.to)}
              seeded={data.seededDefaultParcelsDays}
              onSaved={refresh}
            />
          ))}
        </ul>
      </div>
    </div>
  );
};
